import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LayeredConfigService } from "../src/config/index.ts";
import {
  CONTEXT_WINDOW_CACHE_TTL_MS,
  CONTEXT_WINDOW_WARM_TIMEOUT_MS,
  FALLBACK_CONTEXT_WINDOW,
  LEAD_GUARD_TIMEOUT_MS,
  TEAM_GUARD_AUDIT_TOPIC,
  TeamModeService,
  type LeadGuardAuditEntry,
} from "../src/team-mode-service.ts";

describe("team lead guard context gate does not await model lookup", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.useRealTimers();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function setup(listModelsImpl?: () => Promise<readonly { id: string; provider: string; contextWindow?: number }[]>) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-home-"));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mira-repo-"));
    dirs.push(home, repo);
    fs.mkdirSync(path.join(repo, ".mira"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".mira", "config.yml"),
      "team:\n  guard:\n    contextGate: 80\n",
      "utf8",
    );
    const kernel = createKernel();
    kernel.services.register(
      "config.layered",
      new LayeredConfigService({
        globalConfigPath: path.join(home, "config.yml"),
        homeDir: home,
      }),
      "core",
    );
    const handoffs: string[] = [];
    kernel.services.register(
      "sessions",
      {
        getSession: (id: string) => ({
          id,
          cwd: repo,
          model: { id: "m1", provider: "p1" },
        }),
        notifySessionUpdated: () => undefined,
        requestContextHandoff: (id: string) => {
          handoffs.push(id);
        },
      },
      "core",
    );
    let listCalls = 0;
    kernel.services.register(
      "models",
      {
        listModels: () => {
          listCalls += 1;
          if (listModelsImpl) return listModelsImpl();
          // Never settles: a slow runtime must not stall the guard.
          return new Promise<never>(() => undefined);
        },
      },
      "core",
    );
    const audits: LeadGuardAuditEntry[] = [];
    kernel.events.on<LeadGuardAuditEntry>(TEAM_GUARD_AUDIT_TOPIC, (e) => {
      audits.push(e);
    });
    const teamMode = new TeamModeService(kernel);
    return { teamMode, repo, handoffs, audits, listCalls: () => listCalls };
  }

  const taskInput = (cwd: string) => ({
    phase: "tool.before" as const,
    sessionId: "lead-722",
    cwd,
    toolName: "task",
    args: { tasks: [{ agent: "coder", task: "do it" }] },
  });

  it("enforces percentage contextGate via fallback window on cold cache without fail-open", async () => {
    const { teamMode, repo, handoffs, audits, listCalls } = setup();
    await teamMode.setMode({ sessionId: "lead-722", mode: "on", cwd: repo });
    // Test-only access to private state: seeds tokens >= 80% of FALLBACK_CONTEXT_WINDOW (128k).
    const internals = teamMode as unknown as {
      contextTokensBySession: Map<string, number>;
    };
    internals.contextTokensBySession.set("lead-722", Math.ceil(FALLBACK_CONTEXT_WINDOW * 0.85));

    const started = Date.now();
    const verdict = await teamMode.createLeadGuardHook().run(taskInput(repo));

    expect(verdict.allow).toBe(true);
    expect(Date.now() - started).toBeLessThan(LEAD_GUARD_TIMEOUT_MS / 2);
    expect(audits).toHaveLength(0);
    // The lookup is warmed in the background (once), not awaited.
    expect(listCalls()).toBe(1);
    // Cold cache uses FALLBACK_CONTEXT_WINDOW instead of silently skipping the gate.
    expect(handoffs).toEqual(["lead-722"]);
  });

  it("releases warming key on timeout, writes negative cache, retries after TTL, and stamps cache at completion time", async () => {
    // NOTE: bun:test's vitest shim lacks vi.setSystemTime / vi.advanceTimersByTimeAsync;
    // use useFakeTimers({ now }) + sync advanceTimersByTime + microtask flush.
    vi.useFakeTimers({ now: 1_000_000 } as never);
    const advance = async (ms: number) => {
      vi.advanceTimersByTime(ms);
      for (let i = 0; i < 8; i += 1) await new Promise<void>((r) => queueMicrotask(r));
    };

    let attempt = 0;
    const { teamMode, repo, audits, listCalls } = setup(() => {
      attempt += 1;
      if (attempt === 1) {
        // First attempt hangs forever.
        return new Promise<never>(() => undefined);
      }
      // Second attempt resolves after 500ms with the real 200k window.
      return new Promise((resolve) => {
        setTimeout(() => resolve([{ id: "m1", provider: "p1", contextWindow: 200_000 }]), 500);
      });
    });
    await teamMode.setMode({ sessionId: "lead-722", mode: "on", cwd: repo });
    // Test-only access to private state: seeds tokens and inspects cache/warming state.
    const internals = teamMode as unknown as {
      contextTokensBySession: Map<string, number>;
      contextWindowCache: Map<string, { at: number; value: number | undefined }>;
      contextWindowWarming: Set<string>;
    };
    internals.contextTokensBySession.set("lead-722", 110_000);

    const hook = teamMode.createLeadGuardHook();

    // 1. First dispatch starts warming (attempt 1 hangs).
    await hook.run(taskInput(repo));
    expect(listCalls()).toBe(1);
    expect(internals.contextWindowWarming.has("p1/m1")).toBe(true);

    // 2. Warm-up times out -> negative cache written and warming key released.
    await advance(CONTEXT_WINDOW_WARM_TIMEOUT_MS);
    expect(internals.contextWindowWarming.has("p1/m1")).toBe(false);
    expect(internals.contextWindowCache.get("p1/m1")).toEqual({
      at: 1_000_000 + CONTEXT_WINDOW_WARM_TIMEOUT_MS,
      value: undefined,
    });

    // 3. Within negative-cache TTL, another dispatch does not re-trigger listModels.
    await hook.run(taskInput(repo));
    expect(listCalls()).toBe(1);

    // 4. After TTL expires, next dispatch retries listModels (attempt 2).
    await advance(CONTEXT_WINDOW_CACHE_TTL_MS);
    const retryStartedAt = Date.now();
    await hook.run(taskInput(repo));
    expect(listCalls()).toBe(2);

    // 5. Attempt 2 finishes 500ms later -> cache timestamp is completion time, not start time.
    await advance(500);
    expect(internals.contextWindowCache.get("p1/m1")).toEqual({
      at: retryStartedAt + 500,
      value: 200_000,
    });
    expect(audits).toHaveLength(0);
  });

  it("uses a stale cached window for the handoff decision instead of waiting for a refresh", async () => {
    const { teamMode, repo, handoffs, audits } = setup();
    await teamMode.setMode({ sessionId: "lead-722", mode: "on", cwd: repo });
    // Test-only access to private state: seeds tokens and a stale window cache.
    const internals = teamMode as unknown as {
      contextTokensBySession: Map<string, number>;
      contextWindowCache: Map<string, { at: number; value: number | undefined }>;
    };
    internals.contextTokensBySession.set("lead-722", 90_000);
    internals.contextWindowCache.set("p1/m1", { at: Date.now() - 60_000, value: 100_000 });

    const verdict = await teamMode.createLeadGuardHook().run(taskInput(repo));

    expect(verdict.allow).toBe(true);
    expect(audits).toHaveLength(0);
    expect(handoffs).toEqual(["lead-722"]);
  });
});

describe("team lead guard fail-open", () => {
  it("fails open and audits when guard evaluation never settles", async () => {
    const kernel = createKernel();
    const audits: LeadGuardAuditEntry[] = [];
    kernel.events.on<LeadGuardAuditEntry>(TEAM_GUARD_AUDIT_TOPIC, (e) => {
      audits.push(e);
    });
    const service = new TeamModeService(kernel);
    // Test-only access to a private method: simulates an evaluation that never settles.
    const internals = service as unknown as { evaluateLeadGuard: () => Promise<never> };
    internals.evaluateLeadGuard = () => new Promise(() => undefined);
    const hook = service.createLeadGuardHook();

    const verdict = await hook.run({
      phase: "tool.before",
      sessionId: "lead-hang",
      cwd: process.cwd(),
      toolName: "task",
      args: {},
    });

    expect(verdict.allow).toBe(true);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      outcome: "fail-open",
      sessionId: "lead-hang",
      toolName: "task",
      error: `timed out after ${LEAD_GUARD_TIMEOUT_MS}ms`,
    });
  }, 10_000);

  it("allows the call and emits an audit entry when guard evaluation fails", async () => {
    const kernel = createKernel();
    kernel.services.register("config.layered", {
      getSnapshot() {
        throw new Error("config unavailable");
      },
    });
    const audits: LeadGuardAuditEntry[] = [];
    kernel.events.on<LeadGuardAuditEntry>(TEAM_GUARD_AUDIT_TOPIC, (e) => {
      audits.push(e);
    });
    const hook = new TeamModeService(kernel).createLeadGuardHook();

    expect(hook.failMode).toBe("open");
    expect(LEAD_GUARD_TIMEOUT_MS).toBe(2_000);
    const verdict = await hook.run({
      phase: "tool.before",
      sessionId: "lead-1",
      cwd: process.cwd(),
      toolName: "write",
      args: { path: "src/index.ts" },
    });

    expect(verdict.allow).toBe(true);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      outcome: "fail-open",
      sessionId: "lead-1",
      toolName: "write",
      error: "config unavailable",
    });
  });
});
