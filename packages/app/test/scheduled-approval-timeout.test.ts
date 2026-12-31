import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
import { afterEach, describe, expect, it } from "vitest";
import { resolveMiraTmpDir } from "../src/mira-config.ts";
import {
  SESSION_APPROVAL_RESOLVED_TOPIC,
  SessionService,
  type SessionApprovalResolvedPayload,
} from "../src/session-service.ts";
import { OutputSpillStore } from "../src/tools/spill-store.ts";

interface CapturedNotification {
  readonly source: string;
  readonly title: string;
  readonly message: string;
  readonly tone: string;
  readonly level?: string;
  readonly externalOnly?: boolean;
  readonly attentionKind?: string;
  readonly attentionId?: string;
}

class BlockingApprovalRuntime implements AgentRuntime {
  readonly id = "stub-blocking-approval";
  private seq = 0;
  readonly responded: Array<{
    sessionId: string;
    req: ApprovalRequestId;
    decision: Decision;
  }> = [];
  private readonly waiters = new Map<ApprovalRequestId, (decision: Decision) => void>();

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
      permissionModes: ["auto", "default", "turbo"],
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
    const waiters = this.waiters;
    return {
      ref,
      async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
        const reqId = `req_${sessionId}` as ApprovalRequestId;
        const decisionPromise = new Promise<Decision>((resolve) => {
          waiters.set(reqId, resolve);
        });
        yield {
          type: "approval.request",
          id: reqId,
          action: "bash",
          detail: {
            toolName: "bash",
            input: { command: "echo hi > /tmp/out.md" },
          },
        };
        const decision = await decisionPromise;
        yield {
          type: "text.delta",
          text:
            decision.kind === "deny"
              ? `Continued after deny: ${decision.reason ?? ""}`
              : "Allowed",
        };
        yield { type: "turn.end", reason: "done" };
      },
      async abort() {
        for (const [id, resolve] of waiters) {
          waiters.delete(id);
          resolve({ kind: "deny", reason: "aborted" });
        }
      },
      async setModel(_model: ModelRef) {},
      async respond(req: ApprovalRequestId, decision: Decision) {
        responded.push({ sessionId, req, decision });
        const resolve = waiters.get(req);
        if (resolve) {
          waiters.delete(req);
          resolve(decision);
        }
      },
      async dispose() {},
    };
  }

  async resumeSession(_ref: SessionRef): Promise<RuntimeSession> {
    return this.createSession({ cwd: process.cwd() });
  }
}

describe("scheduled/unattended approval notification & timeout auto-deny", () => {
  const disposables: SessionService[] = [];

  afterEach(async () => {
    for (const svc of disposables.splice(0)) {
      await svc.disposeAll();
    }
  });

  it("immediately notifies via NotificationService and auto-denies after timeout for scheduled sessions", async () => {
    const kernel = createKernel();
    const runtime = new BlockingApprovalRuntime();
    kernel.services.register("runtime", runtime);

    const notifications: CapturedNotification[] = [];
    kernel.services.register("notifications", {
      async notify(input: CapturedNotification) {
        notifications.push(input);
        return { desktop: !input.externalOnly, channels: [] };
      },
    });

    const sessions = new SessionService(kernel, "runtime", {
      scheduledApprovalTimeoutMs: 60,
    });
    disposables.push(sessions);

    const resolvedEvents: SessionApprovalResolvedPayload[] = [];
    kernel.events.on<SessionApprovalResolvedPayload>(
      SESSION_APPROVAL_RESOLVED_TOPIC,
      (ev) => resolvedEvents.push(ev),
    );

    const session = await sessions.createSession({
      cwd: process.cwd(),
      permissionMode: "auto",
      metadata: {
        automationId: "auto-insights-daily",
        automationName: "运行洞察 · 每日检查",
      },
    });
    await sessions.updateSession(session.id, { title: "运行洞察 · 每日检查" });

    // Prompt triggers approval.request -> immediate notification -> timeout auto-deny -> turn finishes.
    await sessions.prompt(session.id, { text: "run daily insights" }, { programmatic: true });

    // Immediate notification was sent with externalOnly: false and level: "needs-user".
    const immediate = notifications.find((n) => n.attentionKind === "approval");
    expect(immediate).toBeDefined();
    expect(immediate?.externalOnly).toBe(false);
    expect(immediate?.level).toBe("needs-user");
    expect(immediate?.title).toContain("定时任务等待审批");
    expect(immediate?.message).toContain("运行洞察 · 每日检查");
    expect(immediate?.message).toContain("bash");

    // Runtime received automatic deny with continuation guidance.
    expect(runtime.responded).toHaveLength(1);
    expect(runtime.responded[0]?.decision.kind).toBe("deny");
    expect(
      runtime.responded[0]?.decision.kind === "deny"
        ? runtime.responded[0]?.decision.reason
        : "",
    ).toContain("timed out");

    // Approval resolved event emitted and session is no longer stuck in waiting_approval.
    expect(resolvedEvents).toHaveLength(1);
    expect(resolvedEvents[0]?.status).toBe("denied");
    expect(sessions.listPendingApprovals(session.id)).toHaveLength(0);
    expect(sessions.getSession(session.id)?.activity?.state).not.toBe("waiting_approval");
  });

  it("cancels timeout when scheduled approval is manually resolved before deadline", async () => {
    const kernel = createKernel();
    const runtime = new BlockingApprovalRuntime();
    kernel.services.register("runtime", runtime);
    kernel.services.register("notifications", {
      async notify() {
        return { desktop: true, channels: [] };
      },
    });

    const sessions = new SessionService(kernel, "runtime", {
      scheduledApprovalTimeoutMs: 150,
    });
    disposables.push(sessions);

    const session = await sessions.createSession({
      cwd: process.cwd(),
      permissionMode: "auto",
      metadata: { automationId: "auto-manual" },
    });

    const approvalPromise = sessions.requestInteractiveApproval(session.id, {
      action: "automation.create",
      detail: { toolName: "automation" },
    });

    const pending = sessions.listPendingApprovals(session.id);
    expect(pending).toHaveLength(1);
    await sessions.respond(session.id, pending[0]!.id, { kind: "allow", scope: "once" });

    const decision = await approvalPromise;
    expect(decision.kind).toBe("allow");

    // Wait past the original timeout to ensure no duplicate deny or error occurs.
    await new Promise((r) => setTimeout(r, 200));
    expect(sessions.listPendingApprovals(session.id)).toHaveLength(0);
    expect(sessions.getSession(session.id)?.activity?.state).not.toBe("waiting_approval");
  });

  it("immediately notifies and auto-denies after timeout for unattended sessions", async () => {
    const kernel = createKernel();
    const runtime = new BlockingApprovalRuntime();
    kernel.services.register("runtime", runtime);

    const notifications: CapturedNotification[] = [];
    kernel.services.register("notifications", {
      async notify(input: CapturedNotification) {
        notifications.push(input);
        return { desktop: !input.externalOnly, channels: [] };
      },
    });

    const sessions = new SessionService(kernel, "runtime", {
      scheduledApprovalTimeoutMs: 50,
    });
    disposables.push(sessions);

    const session = await sessions.createSession({
      cwd: process.cwd(),
      permissionMode: "auto",
    });

    kernel.services.register("unattended", {
      isActiveForSession: (sid: string) => sid === session.id,
    });

    const decision = await sessions.requestInteractiveApproval(session.id, {
      action: "change_gate.merge",
      detail: { userOnly: true, toolName: "change_gate" },
    });

    expect(decision).toMatchObject({ kind: "deny", automatic: true });
    expect(decision.kind === "deny" ? decision.reason : "").toContain("timed out");
    const immediate = notifications.find((n) => n.attentionKind === "approval");
    expect(immediate).toBeDefined();
    expect(immediate?.externalOnly).toBe(false);
    expect(immediate?.title).toContain("无人值守会话等待审批");
    expect(sessions.listPendingApprovals(session.id)).toHaveLength(0);
    expect(sessions.getSession(session.id)?.activity?.state).not.toBe("waiting_approval");
  });

  it("keeps ordinary interactive sessions on externalOnly notification without auto-timeout", async () => {
    const kernel = createKernel();
    const runtime = new BlockingApprovalRuntime();
    kernel.services.register("runtime", runtime);

    const notifications: CapturedNotification[] = [];
    kernel.services.register("notifications", {
      async notify(input: CapturedNotification) {
        notifications.push(input);
        return { desktop: !input.externalOnly, channels: [] };
      },
    });

    const sessions = new SessionService(kernel, "runtime", {
      scheduledApprovalTimeoutMs: 40,
    });
    disposables.push(sessions);

    const session = await sessions.createSession({
      cwd: process.cwd(),
      permissionMode: "auto",
    });

    const approvalPromise = sessions.requestInteractiveApproval(session.id, {
      action: "bash",
      detail: { toolName: "bash" },
    });

    await new Promise((r) => setTimeout(r, 90));
    // Still pending — interactive sessions do NOT auto-deny on scheduled timeout.
    expect(sessions.listPendingApprovals(session.id)).toHaveLength(1);
    expect(notifications.find((n) => n.attentionKind === "approval")?.externalOnly).toBe(true);

    const pending = sessions.listPendingApprovals(session.id)[0]!;
    await sessions.respond(session.id, pending.id, { kind: "allow", scope: "once" });
    expect((await approvalPromise).kind).toBe("allow");
  });

  it("auto-denies a teammate approval in an interactive session while the lead keeps waiting", async () => {
    const kernel = createKernel();
    const runtime = new BlockingApprovalRuntime();
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel, "runtime", {
      teammateApprovalTimeoutMs: 40,
    });
    disposables.push(sessions);

    const lead = await sessions.createSession({ cwd: process.cwd(), permissionMode: "auto" });
    const teammate = await sessions.createSession({
      cwd: process.cwd(),
      permissionMode: "auto",
      metadata: { parentSessionId: lead.id },
    });

    void sessions.requestInteractiveApproval(lead.id, { action: "bash" });
    await sessions.prompt(teammate.id, { text: "write outside" }, { programmatic: true });

    expect(runtime.responded).toHaveLength(1);
    expect(runtime.responded[0]?.decision).toMatchObject({ kind: "deny", automatic: true });
    expect(sessions.listPendingApprovals(teammate.id)).toHaveLength(0);
    expect(sessions.listPendingApprovals(lead.id)).toHaveLength(1);
  });

  it("includes Mira tmp directory in session allowedWriteRoots and spills outputs under Mira tmp", async () => {
    const kernel = createKernel();
    const runtime = new BlockingApprovalRuntime();
    kernel.services.register("runtime", runtime);

    const sessions = new SessionService(kernel);
    disposables.push(sessions);

    const session = await sessions.createSession({ cwd: process.cwd() });
    const roots = sessions.getAllowedWriteRoots(session.id);
    const expectedMiraTmp = path.resolve(resolveMiraTmpDir());
    expect(roots).toContain(expectedMiraTmp);

    const spillStore = new OutputSpillStore();
    expect(spillStore.getSpillDir()).toBe(path.join(resolveMiraTmpDir(), "output-spill"));
    expect(spillStore.getSpillDir()).not.toBe(path.join(os.tmpdir(), "mira-output-spill"));

    // Verify spill directory follows MIRA_HOME rather than system /tmp.
    const prevMiraHome = process.env.MIRA_HOME;
    process.env.MIRA_HOME = "/var/lib/mira-custom-home";
    try {
      expect(spillStore.getSpillDir()).toBe(
        path.join("/var/lib/mira-custom-home", "tmp", "output-spill"),
      );
    } finally {
      if (prevMiraHome === undefined) {
        delete process.env.MIRA_HOME;
      } else {
        process.env.MIRA_HOME = prevMiraHome;
      }
    }

    // Also verify scripts/release.ts uses Mira tmp instead of os.tmpdir().
    const releaseScript = fs.readFileSync(
      path.resolve(import.meta.dirname, "../../../scripts/release.ts"),
      "utf8",
    );
    expect(releaseScript).not.toContain("os.tmpdir()");
  });
});
