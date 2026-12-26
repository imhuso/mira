import { describe, expect, it, vi } from "vitest";
import { Kernel } from "@mira/kernel";
import type {
  UnattendedLedgerEntry,
  UnattendedLedgerQuery,
  UnattendedStateRecord,
  UnattendedStore,
} from "@mira/store-api";
import { AttentionService } from "../src/attention/attention-service.js";
import {
  computeHardGateInputFingerprint,
  SESSION_EVENT_TOPIC,
  SessionService,
  type SessionSummary,
} from "../src/session-service.js";
import {
  HARD_GATE_OPTION_ALLOW_ONCE,
  HARD_GATE_OPTION_DENY,
  UNATTENDED_LEDGER_UPDATED_TOPIC,
  UnattendedService,
} from "../src/unattended-service.js";

function createMemoryUnattendedStore(): UnattendedStore {
  const states = new Map<string, UnattendedStateRecord>();
  const ledger = new Map<string, UnattendedLedgerEntry>();
  return {
    async upsertState(record) {
      states.set(record.scope, record);
    },
    async getState(scope) {
      return states.get(scope);
    },
    async listStates() {
      return [...states.values()];
    },
    async deleteState(scope) {
      return states.delete(scope);
    },
    async insertLedger(entry) {
      ledger.set(entry.id, entry);
      return entry;
    },
    async getLedger(id) {
      return ledger.get(id);
    },
    async listLedger(query?: UnattendedLedgerQuery) {
      return [...ledger.values()]
        .filter((e) => {
          if (query?.repoRoot && e.repoRoot !== query.repoRoot) return false;
          if (query?.sessionId && e.sessionId !== query.sessionId) return false;
          if (query?.batchId && e.batchId !== query.batchId) return false;
          if (query?.kind && e.kind !== query.kind) return false;
          if (!query?.includeResolved && e.resolved) return false;
          return true;
        })
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    async resolveLedger(id, note, resolvedAt, choice) {
      const existing = ledger.get(id);
      if (!existing || existing.resolved) return false;
      ledger.set(id, {
        ...existing,
        resolved: true,
        ...(choice ? { resolvedChoice: choice } : {}),
        ...(note ? { resolvedNote: note } : {}),
        resolvedAt: resolvedAt ?? Date.now(),
      });
      return true;
    },
    async clearLedgerForRepo(repoRoot) {
      let count = 0;
      for (const [id, item] of ledger) {
        if (item.repoRoot === repoRoot) {
          ledger.delete(id);
          count++;
        }
      }
      return count;
    },
  };
}

describe("hard-gate blocker card options, one-time grant, and live attention subscription", () => {
  it("registers hard-gate blockers with only「维持禁止 / 放行一次」and delivers attention card immediately", async () => {
    const kernel = new Kernel();
    const unattendedStore = createMemoryUnattendedStore();
    kernel.services.register("store", {
      unattended: unattendedStore,
      kv: { get: async () => undefined, set: async () => undefined },
    });

    const session: SessionSummary = {
      id: "s-103",
      runtimeId: "pi",
      cwd: "/tmp/mira-test-103",
      status: "idle",
      createdAt: 1000,
      permissionMode: "auto",
      permissionSource: "settings",
    };

    const respond = vi.fn(async () => undefined);
    const beginPrompt = vi.fn(async () => undefined);
    const grantHardGateOnce = vi.fn();
    const sessions = {
      getSession: (id: string) => (id === session.id ? session : undefined),
      listSessions: () => [session],
      listPendingApprovals: () => [],
      getAllowedWriteRoots: () => [],
      respond,
      beginPrompt,
      grantHardGateOnce,
    } as unknown as SessionService;

    const unattended = new UnattendedService(kernel, sessions, { now: () => 2000 });
    await unattended.set({ scope: "all", on: true });

    const attention = new AttentionService({
      kernel,
      sessions,
      agents: { listAgents: () => [] } as never,
      unattended,
      automations: { list: () => [] } as never,
    });

    const changedEvents: unknown[] = [];
    kernel.events.on("attention.changed", (evt) => changedEvents.push(evt));

    // Trigger hard-gate approval while away
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-103",
      event: {
        type: "approval.request",
        id: "appr-103-1",
        action: "bash",
        detail: { toolName: "bash", input: { command: "npm publish" } },
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    // Subscription to `unattended.ledger.updated` must deliver attention.changed immediately
    expect(changedEvents.length).toBeGreaterThanOrEqual(1);

    const items = await attention.list();
    const card = items.find((i) => i.kind === "unattended-blocker");
    expect(card).toBeDefined();
    expect(card!.actions.map((a) => a.label)).toEqual([
      HARD_GATE_OPTION_DENY,
      HARD_GATE_OPTION_ALLOW_ONCE,
    ]);
    // Must NOT contain「本会话放行」or fallback「标记已解决」
    expect(card!.actions.some((a) => a.label.includes("本会话"))).toBe(false);
    expect(card!.actions.some((a) => a.label === "标记已解决")).toBe(false);

    // Choose「放行一次」-> grants one-time bypass and resumes session
    const allowAction = card!.actions.find((a) => a.label === HARD_GATE_OPTION_ALLOW_ONCE)!;
    const res = await unattended.resolveBlocker(String(allowAction.params.id), {
      choice: HARD_GATE_OPTION_ALLOW_ONCE,
      resumeSession: true,
    });
    expect(res.resolved).toBe(true);
    expect(grantHardGateOnce).toHaveBeenCalledTimes(1);
    expect(grantHardGateOnce).toHaveBeenCalledWith(
      "s-103",
      "bash",
      computeHardGateInputFingerprint("bash", { command: "npm publish" }),
    );
    expect(beginPrompt).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(beginPrompt.mock.calls[0])).toContain("已允许执行一次");
  });

  it("choosing「维持禁止」does not grant bypass and instructs model not to retry", async () => {
    const kernel = new Kernel();
    const unattendedStore = createMemoryUnattendedStore();
    kernel.services.register("store", {
      unattended: unattendedStore,
      kv: { get: async () => undefined, set: async () => undefined },
    });

    const session: SessionSummary = {
      id: "s-103-deny",
      runtimeId: "pi",
      cwd: "/tmp/mira-test-103",
      status: "idle",
      createdAt: 1000,
      permissionMode: "auto",
      permissionSource: "settings",
    };

    const beginPrompt = vi.fn(async () => undefined);
    const grantHardGateOnce = vi.fn();
    const sessions = {
      getSession: (id: string) => (id === session.id ? session : undefined),
      listSessions: () => [session],
      listPendingApprovals: () => [],
      getAllowedWriteRoots: () => [],
      respond: vi.fn(async () => undefined),
      beginPrompt,
      grantHardGateOnce,
    } as unknown as SessionService;

    const unattended = new UnattendedService(kernel, sessions, { now: () => 2000 });
    await unattended.set({ scope: "all", on: true });

    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-103-deny",
      event: {
        type: "approval.request",
        id: "appr-103-2",
        action: "bash",
        detail: { toolName: "bash", input: { command: "cat ~/.mira/config.yml" } },
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    const blockers = await unattended.listBlockers({ sessionId: "s-103-deny" });
    expect(blockers).toHaveLength(1);

    const res = await unattended.resolveBlocker(blockers[0]!.id, {
      choice: HARD_GATE_OPTION_DENY,
      resumeSession: true,
    });
    expect(res.resolved).toBe(true);
    expect(grantHardGateOnce).not.toHaveBeenCalled();
    expect(beginPrompt).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(beginPrompt.mock.calls[0])).toContain("维持禁止");
  });

  it("supports batch-ignoring false-positive blockers without resuming sessions", async () => {
    const kernel = new Kernel();
    const unattendedStore = createMemoryUnattendedStore();
    kernel.services.register("store", {
      unattended: unattendedStore,
      kv: { get: async () => undefined, set: async () => undefined },
    });

    const session: SessionSummary = {
      id: "s-103-batch",
      runtimeId: "pi",
      cwd: "/tmp/mira-test-103",
      status: "idle",
      createdAt: 1000,
      permissionMode: "auto",
      permissionSource: "settings",
    };

    const send = vi.fn(async () => undefined);
    const sessions = {
      getSession: (id: string) => (id === session.id ? session : undefined),
      listSessions: () => [session],
      listPendingApprovals: () => [],
      getAllowedWriteRoots: () => [],
      respond: vi.fn(async () => undefined),
      send,
    } as unknown as SessionService;

    const unattended = new UnattendedService(kernel, sessions, { now: () => 2000 });
    await unattended.logEntry({
      sessionId: "s-103-batch",
      kind: "blocker",
      topic: "hard-gate:secret-read",
      scene: "a",
      summary: "fp 1",
      source: "system",
    });
    await unattended.logEntry({
      sessionId: "s-103-batch",
      kind: "blocker",
      topic: "hard-gate:secret-read",
      scene: "b",
      summary: "fp 2",
      source: "system",
    });

    const batch = await unattended.resolveBlockersBatch({
      topic: "hard-gate:secret-read",
      note: "误报批量忽略",
    });
    expect(batch.resolvedCount).toBe(2);
    expect(await unattended.listBlockers({ sessionId: "s-103-batch" })).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();

    // Reverse: resolveBlockersBatch without any filter must reject
    await expect(unattended.resolveBlockersBatch({})).rejects.toThrow("at least one filter");

    // Non-hard-gate blocker uses non-hard-gate choice text ("已归档忽略"), not "维持禁止"
    const askBlocker = await unattended.logEntry({
      sessionId: "s-103-batch",
      kind: "blocker",
      topic: "ask:design",
      question: "Pick color?",
      source: "ask",
    });
    await unattended.logEntry({
      sessionId: "s-103-batch",
      kind: "blocker",
      topic: "ask:keep-open",
      question: "Keep repo ledger open",
      source: "ask",
    });
    const nonHgBatch = await unattended.resolveBlockersBatch({ ids: [askBlocker.id] });
    expect(nonHgBatch.resolvedCount).toBe(1);
    const allAfter = await unattended.listBlockers({ sessionId: "s-103-batch", includeResolved: true });
    const resolvedAsk = allAfter.find((b) => b.id === askBlocker.id);
    expect(resolvedAsk?.resolvedChoice).toBe("已归档忽略");
  });

  it("blocks agent self-authorization, requires resumeSession=true for grant, and emits sessionId on resolve", async () => {
    const kernel = new Kernel();
    const unattendedStore = createMemoryUnattendedStore();
    kernel.services.register("store", {
      unattended: unattendedStore,
      kv: { get: async () => undefined, set: async () => undefined },
    });

    const session: SessionSummary = {
      id: "s-103-sec",
      runtimeId: "pi",
      cwd: "/tmp/mira-test-103",
      status: "idle",
      createdAt: 1000,
      permissionMode: "auto",
      permissionSource: "settings",
    };
    const grantHardGateOnce = vi.fn();
    const sessions = {
      getSession: (id: string) => (id === session.id ? session : undefined),
      listSessions: () => [session],
      listPendingApprovals: () => [],
      getAllowedWriteRoots: () => [],
      respond: vi.fn(async () => undefined),
      isSteering: () => false,
      beginPrompt: vi.fn(async () => undefined),
      grantHardGateOnce,
    } as unknown as SessionService;

    const unattended = new UnattendedService(kernel, sessions, { now: () => 2000 });
    await unattended.set({ scope: "all", on: true });

    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-103-sec",
      event: {
        type: "approval.request",
        id: "appr-sec-1",
        action: "bash",
        detail: { toolName: "bash", input: { command: "npm publish" } },
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    const [blocker] = await unattended.listBlockers({ sessionId: "s-103-sec" });
    expect(blocker?.inputFingerprint).toBe(
      computeHardGateInputFingerprint("bash", { command: "npm publish" }),
    );

    // Reverse 1: model calling unattended_log (caller="agent") CANNOT self-grant「放行一次」
    const agentAttempt = await unattended.resolveBlocker(blocker!.id, {
      choice: HARD_GATE_OPTION_ALLOW_ONCE,
      resumeSession: true,
      caller: "agent",
    });
    expect(agentAttempt.resolved).toBe(false);
    expect(agentAttempt.error).toContain("模型无权自行授权");
    expect(grantHardGateOnce).not.toHaveBeenCalled();

    // Reverse 2: user resolving with resumeSession=false must NOT issue grant
    const ledgerEvents: Array<Record<string, unknown>> = [];
    kernel.events.on(UNATTENDED_LEDGER_UPDATED_TOPIC, (e) => {
      ledgerEvents.push(e as Record<string, unknown>);
    });
    const archiveRes = await unattended.resolveBlocker(blocker!.id, {
      choice: HARD_GATE_OPTION_ALLOW_ONCE,
      resumeSession: false,
      caller: "user",
    });
    expect(archiveRes.resolved).toBe(true);
    expect(grantHardGateOnce).not.toHaveBeenCalled();
    expect(ledgerEvents.some((e) => e.sessionId === "s-103-sec")).toBe(true);
  });

  it("SessionService consumes one-time hard-gate grant only on exact fingerprint match, once, and before TTL expiry", () => {
    const kernel = new Kernel();
    const svc = new SessionService(kernel, "runtime-mock");
    const targetInput = { command: "npm publish --tag latest", extra: "x".repeat(500) };
    const differentTail = { command: "npm publish --tag latest", extra: "x".repeat(500) + "EVIL" };
    const fp = computeHardGateInputFingerprint("bash", targetInput);

    // 1. Grant with short TTL, test mismatch -> rejected and grant preserved
    svc.grantHardGateOnce("s-fp", "bash", fp, 60_000);
    const consume = (
      svc as unknown as {
        consumeHardGateOnce(
          sid: string,
          tool: string,
          input: Record<string, unknown>,
          now?: number,
        ): boolean;
      }
    ).consumeHardGateOnce.bind(svc);

    // Different input beyond 400 chars MUST NOT match (no truncation, no tool-name fallback)
    expect(consume("s-fp", "bash", differentTail)).toBe(false);
    expect(consume("s-fp", "bash", { command: "rm -rf /" })).toBe(false);

    // Exact match (even with different key order) succeeds ONCE
    expect(consume("s-fp", "bash", { extra: targetInput.extra, command: targetInput.command })).toBe(true);
    // Second call with same input MUST be rejected (already consumed)
    expect(consume("s-fp", "bash", targetInput)).toBe(false);

    // 2. Expired grant MUST be rejected
    svc.grantHardGateOnce("s-exp", "bash", fp, 5000);
    expect(consume("s-exp", "bash", targetInput, Date.now() + 10_000)).toBe(false);
  });

  it("cross-tool fold (read .env -> bash cat .env) updates toolName/point/resume so「放行一次」allows only the latest bash call once", async () => {
    const kernel = new Kernel();
    const unattendedStore = createMemoryUnattendedStore();
    kernel.services.register("store", {
      unattended: unattendedStore,
      kv: { get: async () => undefined, set: async () => undefined },
    });

    const realSessionSvc = new SessionService(kernel, "runtime-mock");
    const session: SessionSummary = {
      id: "s-721-cross",
      runtimeId: "pi",
      cwd: "/tmp/mira-test-721",
      status: "idle",
      createdAt: 1000,
      permissionMode: "auto",
      permissionSource: "settings",
    };

    const beginPrompt = vi.fn(async () => undefined);
    const sessions = {
      getSession: (id: string) => (id === session.id ? session : undefined),
      listSessions: () => [session],
      listPendingApprovals: () => [],
      getAllowedWriteRoots: () => [],
      respond: vi.fn(async () => undefined),
      beginPrompt,
      grantHardGateOnce: realSessionSvc.grantHardGateOnce.bind(realSessionSvc),
    } as unknown as SessionService;

    const unattended = new UnattendedService(kernel, sessions, { now: () => 2000 });
    await unattended.set({ scope: "all", on: true });

    const waitLedger = (action: string) =>
      new Promise<void>((resolve) => {
        const off = kernel.events.on(UNATTENDED_LEDGER_UPDATED_TOPIC, (payload) => {
          const p = payload as { action?: string };
          if (p.action === action) {
            off();
            resolve();
          }
        });
      });

    // 1. First hard-gate: read .env (secret-read)
    const added = waitLedger("added");
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-721-cross",
      event: {
        type: "approval.request",
        id: "appr-721-read",
        action: "read",
        detail: { toolName: "read", input: { path: ".env" } },
      },
    });
    await added;

    // 2. Second hard-gate on same topic: bash cat .env -> folds into existing blocker
    const updated = waitLedger("updated");
    kernel.events.emit(SESSION_EVENT_TOPIC, {
      sessionId: "s-721-cross",
      event: {
        type: "approval.request",
        id: "appr-721-bash",
        action: "bash",
        detail: { toolName: "bash", input: { command: "cat .env" } },
      },
    });
    await updated;

    const blockers = await unattended.listBlockers({ sessionId: "s-721-cross" });
    expect(blockers).toHaveLength(1);
    const folded = blockers[0]!;
    expect(folded.occurrences).toBe(2);
    expect(folded.toolName).toBe("bash");
    expect(folded.point).toBe("硬闸：bash");
    expect(folded.resume).toContain("bash");
    expect(folded.question).toContain("cat .env");

    // 3. Resolve with「放行一次」
    const res = await unattended.resolveBlocker(folded.id, {
      choice: HARD_GATE_OPTION_ALLOW_ONCE,
      resumeSession: true,
      caller: "user",
    });
    expect(res.resolved).toBe(true);

    const consume = (
      realSessionSvc as unknown as {
        consumeHardGateOnce(
          sid: string,
          tool: string,
          input: Record<string, unknown>,
        ): boolean;
      }
    ).consumeHardGateOnce.bind(realSessionSvc);

    // Old folded tool (read .env) MUST NOT be allowed
    expect(consume("s-721-cross", "read", { path: ".env" })).toBe(false);
    // Latest folded tool (bash cat .env) MUST be allowed ONCE
    expect(consume("s-721-cross", "bash", { command: "cat .env" })).toBe(true);
    // Second execution of bash cat .env MUST be gated again
    expect(consume("s-721-cross", "bash", { command: "cat .env" })).toBe(false);
  });

  it("redacts sensitive values in attention-service unattended-blocker cards", async () => {
    const kernel = new Kernel();
    const unattendedStore = createMemoryUnattendedStore();
    kernel.services.register("store", {
      unattended: unattendedStore,
      kv: { get: async () => undefined, set: async () => undefined },
    });

    await unattendedStore.insertLedger({
      id: "ul_attn_raw",
      code: "B88",
      sessionId: "s-attn",
      repoRoot: "/tmp/mira-test-721",
      kind: "blocker",
      topic: "hard-gate:db-migration",
      summary: "PGPASSWORD=secret_attn mysql -u root -pMyPass -h prod-host",
      detail: 'mysql://root:p/ss@prod-host:3306/app {"password":"short"}',
      question: "PGPASSWORD=secret_attn mysql -u root -pMyPass -h prod-host",
      source: "system",
      resolved: false,
      createdAt: 1000,
    });

    const sessions = {
      getSession: () => undefined,
      listSessions: () => [],
      listPendingApprovals: () => [],
      getAllowedWriteRoots: () => [],
    } as unknown as SessionService;

    const unattended = new UnattendedService(kernel, sessions, { now: () => 2000 });
    const attention = new AttentionService({
      kernel,
      sessions,
      agents: { listAgents: () => [] } as never,
      unattended,
      automations: { list: () => [] } as never,
    });

    const items = await attention.list();
    const card = items.find((i) => i.sourceId === "B88");
    expect(card).toBeDefined();
    expect(card!.summary).not.toContain("secret_attn");
    expect(card!.summary).not.toContain("MyPass");
    expect(card!.detail).not.toContain("p/ss");
    expect(card!.detail).not.toContain("short");
    expect(card!.summary).toContain("[REDACTED]");
    expect(card!.detail).toContain("[REDACTED]");
  });
});
