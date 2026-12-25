import { describe, expect, it } from "vitest";
import { createKernel } from "@mira/kernel";
import type { SecretaryConfigView } from "@mira/ui-api";
import type { AutomationService } from "../src/automation-service.ts";
import type { NotificationService } from "../src/notification-service.ts";
import type { SessionInboxService } from "../src/session-inbox.ts";
import type { SessionService } from "../src/session-service.ts";
import type { UnattendedService } from "../src/unattended-service.ts";
import { DispatchService } from "../src/secretary/dispatch-service.ts";
import { ReportBridge } from "../src/secretary/report-bridge.ts";

interface FakeSession {
  id: string;
  cwd: string;
  title: string;
  status: string;
  archived: boolean;
  createdAt: number;
  lastActiveAt: number;
  outcome?: { state: string; summary: string; updatedAt: number };
}

interface CapturedNotification {
  message?: string;
}

function createHarness() {
  let now = 2000;
  const kernel = createKernel();
  const sessionsMap = new Map<string, FakeSession>();
  const promptsBySession = new Map<string, string[]>();
  const notifications: CapturedNotification[] = [];

  const sessions = {
    getSession: (id: string) => sessionsMap.get(id),
    listPendingApprovals: () => [],
    beginPrompt: async (id: string, input: { text: string }) => {
      const prompts = promptsBySession.get(id) ?? [];
      prompts.push(input.text);
      promptsBySession.set(id, prompts);
      const session = sessionsMap.get(id);
      if (session) session.status = "running";
      return {};
    },
  } as unknown as SessionService;
  const notificationsService = {
    notify: async (n: CapturedNotification) => {
      notifications.push(n);
    },
  } as unknown as NotificationService;
  const dispatch = new DispatchService({
    kernel,
    sessions,
    inbox: {} as unknown as SessionInboxService,
    automations: {} as unknown as AutomationService,
    notifications: notificationsService,
    listWorkspaces: async () => [],
    getConfig: () => ({}) as unknown as SecretaryConfigView,
    resolveTargetSecretarySessionId: async () => "sec-1",
    getProfileFilePath: () => "/tmp/PROFILE.md",
    onStateChanged: () => {},
    clock: () => now,
  });
  const bridge = new ReportBridge({
    kernel,
    sessions,
    inbox: {} as unknown as SessionInboxService,
    unattended: {
      listBlockers: async () => [],
      hasInFlightBackgroundWork: () => false,
    } as unknown as UnattendedService,
    notifications: notificationsService,
    dispatch,
    resolveTargetSecretarySessionId: async () => "sec-1",
    stallPollIntervalMs: 600_000,
    clock: () => now,
  });

  const addSession = (id: string, extra: Partial<FakeSession> = {}) => {
    const session: FakeSession = {
      id,
      cwd: "/tmp/proj",
      title: "User task",
      status: "idle",
      archived: false,
      createdAt: 1000,
      lastActiveAt: 1000,
      ...extra,
    };
    sessionsMap.set(id, session);
    return session;
  };

  return {
    kernel,
    dispatch,
    bridge,
    sessionsMap,
    notifications,
    addSession,
    setNow: (value: number) => {
      now = value;
    },
    prompts: (id: string) => promptsBySession.get(id) ?? [],
  };
}

async function flushPrompts(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("Secretary grant-origin session tracking", () => {
  it("creates grant-origin tracking on send, excludes quota, reports completion without auto-continue, and cleans up on revoke", async () => {
    const h = createHarness();
    try {
      const target = h.addSession("user-1");
      await h.dispatch.grantSession("user-1", "user_command");

      const sent = await h.dispatch.sendToAuthorizedSession({
        originSessionId: "sec-1",
        targetSessionId: "user-1",
        message: "  Fix   the\n failing tests  ",
      });
      expect(sent).toEqual({ ok: true, sessionId: "user-1" });
      await flushPrompts();
      expect(h.prompts("user-1")).toEqual(["Fix   the\n failing tests"]);

      const created = await h.dispatch.getStore().getDispatch("user-1");
      expect(created).toMatchObject({
        origin: "grant",
        originSessionId: "sec-1",
        projectName: "proj",
        cwd: "/tmp/proj",
        goal: "Fix the failing tests",
        maxContinues: 0,
        autoContinueCount: 0,
        status: "running",
      });

      // Grant-origin tracking must not consume the dispatch concurrency quota.
      h.addSession("work-1", { status: "running" });
      await h.dispatch.getStore().upsertDispatch({
        sessionId: "work-1",
        secretaryId: "default",
        origin: "dispatch",
        cwd: "/tmp/proj",
        goal: "Dispatched task",
        autoContinueCount: 0,
        maxContinues: 3,
        status: "running",
        createdAt: 2000,
        updatedAt: 2000,
      });
      expect(await h.dispatch.countRunningDispatches()).toBe(1);

      // Idle without an outcome ends the turn-ended report; maxContinues=0 never nudges.
      target.status = "idle";
      target.lastActiveAt = 3000;
      h.setNow(3000);
      await h.bridge.evaluateSession("user-1");
      let current = await h.dispatch.getStore().getDispatch("user-1");
      expect(current?.status).toBe("completed");
      expect(current?.autoContinueCount).toBe(0);
      expect(h.prompts("user-1")).toHaveLength(1);

      // Sending again reopens the existing tracker without rewriting origin/goal/budget.
      const resent = await h.dispatch.sendToAuthorizedSession({
        targetSessionId: "user-1",
        message: "Another message",
      });
      expect(resent.ok).toBe(true);
      await flushPrompts();
      current = await h.dispatch.getStore().getDispatch("user-1");
      expect(current?.origin).toBe("grant");
      expect(current?.goal).toBe("Fix the failing tests");
      expect(current?.maxContinues).toBe(0);
      expect(current?.status).toBe("running");
      expect(h.prompts("user-1")).toHaveLength(2);

      // A done outcome flows through ReportBridge as goal-complete without extra prompts.
      target.status = "idle";
      target.outcome = {
        state: "done",
        summary: "authenticated flow fixed",
        updatedAt: 4000,
      };
      target.lastActiveAt = 4000;
      h.setNow(4000);
      await h.bridge.evaluateSession("user-1");
      current = await h.dispatch.getStore().getDispatch("user-1");
      expect(current?.status).toBe("completed");
      expect(current?.lastOutcome).toContain("authenticated flow fixed");
      expect(current?.autoContinueCount).toBe(0);
      expect(h.prompts("user-1")).toHaveLength(2);
      expect(
        h.notifications.some((n) =>
          String(n.message ?? "").includes("authenticated flow fixed"),
        ),
      ).toBe(true);

      // Revoking the grant drops the grant-origin tracker and blocks further sends/reports.
      const revoked = await h.dispatch.revokeGrant("user-1");
      expect(revoked.revoked).toBe(true);
      expect(await h.dispatch.getStore().getDispatch("user-1")).toBeUndefined();
      expect(await h.dispatch.isSessionAuthorized("user-1")).toBe(false);

      const denied = await h.dispatch.sendToAuthorizedSession({
        targetSessionId: "user-1",
        message: "after revoke",
      });
      expect(denied).toMatchObject({ ok: false, status: "unauthorized" });

      target.status = "idle";
      target.outcome = undefined;
      target.lastActiveAt = 5000;
      h.setNow(5000);
      await h.bridge.evaluateSession("user-1");
      expect(await h.dispatch.getStore().getDispatch("user-1")).toBeUndefined();
      expect(h.prompts("user-1")).toHaveLength(2);
    } finally {
      h.bridge.dispose();
    }
  });

  it("preserves existing dispatch-origin tracking on send, keeps it on revoke, and prunes stale grant tracking", async () => {
    const h = createHarness();
    try {
      h.addSession("work-1");
      await h.dispatch.getStore().upsertDispatch({
        sessionId: "work-1",
        secretaryId: "default",
        origin: "dispatch",
        cwd: "/tmp/proj",
        goal: "Original goal",
        autoContinueCount: 2,
        maxContinues: 5,
        status: "completed",
        createdAt: 1000,
        updatedAt: 1500,
      });

      const sent = await h.dispatch.sendToAuthorizedSession({
        targetSessionId: "work-1",
        message: "Continue",
      });
      expect(sent.ok).toBe(true);
      await flushPrompts();
      const reopened = await h.dispatch.getStore().getDispatch("work-1");
      expect(reopened).toMatchObject({
        origin: "dispatch",
        goal: "Original goal",
        autoContinueCount: 2,
        maxContinues: 5,
        status: "running",
      });

      // Revoking a grant on a dispatched session must not delete its dispatch record.
      await h.dispatch.grantSession("work-1", "user_command");
      await h.dispatch.revokeGrant("work-1");
      expect(await h.dispatch.getStore().getDispatch("work-1")).toBeDefined();

      // A grant-origin record without a grant grants no access and is pruned by the bridge.
      const stale = h.addSession("stale-1");
      await h.dispatch.getStore().upsertDispatch({
        sessionId: "stale-1",
        secretaryId: "default",
        origin: "grant",
        cwd: "/tmp/proj",
        goal: "Stale grant goal",
        autoContinueCount: 0,
        maxContinues: 0,
        status: "running",
        createdAt: 2000,
        updatedAt: 2000,
      });
      expect(await h.dispatch.isSessionAuthorized("stale-1")).toBe(false);

      stale.status = "idle";
      stale.outcome = { state: "done", summary: "should not report", updatedAt: 3000 };
      stale.lastActiveAt = 3000;
      h.setNow(3000);
      await h.bridge.evaluateSession("stale-1");
      expect(await h.dispatch.getStore().getDispatch("stale-1")).toBeUndefined();
      expect(
        h.notifications.some((n) => String(n.message ?? "").includes("should not report")),
      ).toBe(false);
    } finally {
      h.bridge.dispose();
    }
  });
});
