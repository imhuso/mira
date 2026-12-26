import { createKernel } from "@mira/kernel";
import type {
  AgentRuntime,
  ApprovalRequestId,
  Decision,
  ModelInfo,
  ModelRef,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import {
  SESSION_APPROVAL_RESOLVED_TOPIC,
  SessionService,
  type SessionApprovalResolvedPayload,
} from "../src/session-service.ts";

class StubApprovalRuntime implements AgentRuntime {
  readonly id = "stub-approval";
  private seq = 0;
  readonly responded: Array<{
    sessionId: string;
    req: ApprovalRequestId;
    decision: Decision;
  }> = [];

  capabilities(): RuntimeCapabilities {
    return {
      subagents: false,
      sessionResume: true,
      thinkingStream: false,
      approvalCallback: true,
      mcp: false,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      listModels: false,
      modelSwitchInTurn: false,
      permissionModes: ["auto", "default"],
    };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    return [];
  }

  supportedApis(): readonly string[] {
    return [];
  }

  async createSession(_opts: SessionOptions): Promise<RuntimeSession> {
    const sessionId = `rt-${++this.seq}`;
    const ref: SessionRef = { runtimeId: this.id, sessionId };
    const responded = this.responded;
    return {
      ref,
      async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
        yield { type: "turn.end", reason: "done" };
      },
      async abort() {},
      async setModel(_model: ModelRef) {},
      async respond(req: ApprovalRequestId, decision: Decision) {
        responded.push({ sessionId, req, decision });
      },
      async dispose() {},
    };
  }

  async resumeSession(_ref: SessionRef): Promise<RuntimeSession> {
    return this.createSession({ cwd: process.cwd() });
  }
}

describe("SessionService forwarded approval lifecycle", () => {
  it("clears forwarded mapping and emits session.approval.resolved when child responds directly", async () => {
    const kernel = createKernel();
    const runtime = new StubApprovalRuntime();
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const parent = await sessions.createSession({ cwd: process.cwd() });
    const child = await sessions.createSession({
      cwd: process.cwd(),
    });

    const resolvedEvents: SessionApprovalResolvedPayload[] = [];
    const agentResolved: unknown[] = [];
    kernel.events.on<SessionApprovalResolvedPayload>(
      SESSION_APPROVAL_RESOLVED_TOPIC,
      (ev) => resolvedEvents.push(ev),
    );
    kernel.events.on("agent.approval.resolved", (ev) => agentResolved.push(ev));

    const reqId = "dv_child_direct_1" as ApprovalRequestId;
    sessions.registerForwardedApproval(reqId, child.id, "agent_1", parent.id);

    await sessions.respond(child.id, reqId, { kind: "allow", scope: "once" });

    expect(runtime.responded).toHaveLength(1);
    expect(runtime.responded[0]?.req).toBe(reqId);
    expect(resolvedEvents).toEqual([
      {
        requestId: reqId,
        sessionId: child.id,
        status: "allowed",
        decision: { kind: "allow", scope: "once" },
        parentSessionId: parent.id,
        childSessionId: child.id,
      },
    ]);
    expect(agentResolved).toHaveLength(1);
  });

  it("clears forwarded approvals and broadcasts expired when child session is disposed", async () => {
    const kernel = createKernel();
    const runtime = new StubApprovalRuntime();
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    const parent = await sessions.createSession({ cwd: process.cwd() });
    const child = await sessions.createSession({
      cwd: process.cwd(),
    });

    const resolvedEvents: SessionApprovalResolvedPayload[] = [];
    kernel.events.on<SessionApprovalResolvedPayload>(
      SESSION_APPROVAL_RESOLVED_TOPIC,
      (ev) => resolvedEvents.push(ev),
    );

    const reqId = "dv_child_dispose_1" as ApprovalRequestId;
    sessions.registerForwardedApproval(reqId, child.id, "agent_2", parent.id);

    await sessions.disposeSession(child.id);

    expect(resolvedEvents).toEqual([
      {
        requestId: reqId,
        sessionId: child.id,
        status: "expired",
        parentSessionId: parent.id,
        childSessionId: child.id,
      },
    ]);
  });
});
