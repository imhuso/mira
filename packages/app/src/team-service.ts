import * as crypto from "node:crypto";
import type { Kernel } from "@mira/kernel";
import type { PermissionMode } from "@mira/runtime-api";
import type { Store } from "@mira/store-api";
import type { AgentService } from "./agent-service.ts";
import { loadRolePrompt, type SubagentEffort } from "./subagent-helpers.ts";

export const ROLE_EXTENSION_POINT = "role";
export const FLOW_EXTENSION_POINT = "flow";
export const GATE_EXTENSION_POINT = "gate";

export const TEAM_UPDATED_TOPIC = "team.updated";
export const TEAM_GATE_UPDATED_TOPIC = "team.gate.updated";
const TEAM_KV_PREFIX = "team:";

export interface TeamRoleDefinition {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly effort?: SubagentEffort;
  readonly permissionMode?: PermissionMode;
}

export type TeamStepKind = "role" | "gate";
export type TeamStepStatus =
  | "pending"
  | "running"
  | "passed"
  | "blocked"
  | "skipped";

export type TeamRunStatus =
  | "running"
  | "waiting_gate"
  | "completed"
  | "blocked"
  | "aborted";

export interface TeamFlowStepSpec {
  readonly id: string;
  readonly label: string;
  readonly kind: TeamStepKind;
  readonly role?: string;
  readonly gateKind?: "review" | "test" | "approval" | string;
  readonly promptTemplate?: string;
}

export interface TeamFlowDefinition {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly steps: readonly TeamFlowStepSpec[];
}

export interface TeamGateEvaluator {
  readonly kind: string;
  evaluate(ctx: {
    readonly run: TeamRun;
    readonly step: TeamStepState;
  }): Promise<{ readonly passed: boolean; readonly reason?: string }>;
}

export interface TeamStepState {
  readonly id: string;
  readonly label: string;
  readonly kind: TeamStepKind;
  readonly role?: string;
  readonly gateKind?: string;
  readonly status: TeamStepStatus;
  readonly agentId?: string;
  readonly childSessionId?: string;
  readonly summary?: string;
  readonly reason?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export interface TeamRun {
  readonly id: string;
  readonly flowId: string;
  readonly cwd: string;
  readonly goal: string;
  readonly parentSessionId?: string;
  readonly autoDispatch?: boolean;
  readonly agentIds?: readonly string[];
  readonly status: TeamRunStatus;
  readonly currentStepIndex: number;
  readonly steps: readonly TeamStepState[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export const BUILTIN_TEAM_ROLES: readonly TeamRoleDefinition[] = [
  {
    id: "coder",
    label: "Coder",
    description: "Implements features and bug fixes in the workspace",
    systemPrompt:
      "You are the Coder role. Implement the requested change cleanly, following repository conventions and keeping diffs focused.",
    effort: "medium",
  },
  {
    id: "reviewer",
    label: "Reviewer",
    description: "Reviews code changes for correctness, edge cases, and architecture compliance",
    systemPrompt:
      "You are the Reviewer role. Inspect the workspace diff thoroughly for bugs, edge cases, dependency violations, and missing tests.",
    effort: "medium",
  },
  {
    id: "tester",
    label: "Tester",
    description: "Verifies behavior with automated checks, tests, and regression cases",
    systemPrompt:
      "You are the Tester role. Run static checks and tests, add regression coverage for edge cases, and report clear pass/fail evidence.",
    effort: "low",
  },
];

export const BUILTIN_TEAM_FLOWS: readonly TeamFlowDefinition[] = [
  {
    id: "code-review-test",
    label: "Code -> Review -> Test",
    description: "Standard engineering flow: implement, review gate, and verification gate",
    steps: [
      {
        id: "code",
        label: "Implementation",
        kind: "role",
        role: "coder",
      },
      {
        id: "review",
        label: "Code Review Gate",
        kind: "gate",
        role: "reviewer",
        gateKind: "review",
      },
      {
        id: "test",
        label: "Test Verification Gate",
        kind: "gate",
        role: "tester",
        gateKind: "test",
      },
    ],
  },
];

export class TeamService {
  private readonly kernel: Kernel;
  private readonly runs = new Map<string, TeamRun>();

  constructor(kernel: Kernel) {
    this.kernel = kernel;
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  async hydrateFromStore(): Promise<void> {
    const store = this.getStore();
    if (!store) return;
    if (typeof store.kv.listEntries === "function") {
      const entries = await store.kv.listEntries<TeamRun>(TEAM_KV_PREFIX);
      for (const { value: saved } of entries) {
        if (saved && typeof saved.id === "string") {
          this.runs.set(saved.id, saved);
        }
      }
      return;
    }
    const keys = await store.kv.list(TEAM_KV_PREFIX);
    for (const k of keys) {
      const saved = await store.kv.get<TeamRun>(k);
      if (saved && typeof saved.id === "string") {
        this.runs.set(saved.id, saved);
      }
    }
  }

  private async persistRun(run: TeamRun): Promise<void> {
    this.runs.set(run.id, run);
    const store = this.getStore();
    if (store) {
      await store.kv.set(`${TEAM_KV_PREFIX}${run.id}`, run);
    }
    this.kernel.events.emit(TEAM_UPDATED_TOPIC, run);
  }

  listRoles(cwd?: string): readonly TeamRoleDefinition[] {
    const contributed =
      this.kernel.contributions.getAll<TeamRoleDefinition>(ROLE_EXTENSION_POINT);
    const byId = new Map<string, TeamRoleDefinition>();
    for (const r of BUILTIN_TEAM_ROLES) {
      byId.set(r.id, r);
    }
    for (const r of contributed) {
      byId.set(r.id, r);
    }
    if (!cwd) return Array.from(byId.values());
    return Array.from(byId.values()).map((role) => {
      const override = loadRolePrompt(role.id, cwd);
      return override ? { ...role, systemPrompt: override } : role;
    });
  }

  listFlows(): readonly TeamFlowDefinition[] {
    const contributed =
      this.kernel.contributions.getAll<TeamFlowDefinition>(FLOW_EXTENSION_POINT);
    const byId = new Map<string, TeamFlowDefinition>();
    for (const f of BUILTIN_TEAM_FLOWS) {
      byId.set(f.id, f);
    }
    for (const f of contributed) {
      byId.set(f.id, f);
    }
    return Array.from(byId.values());
  }

  private isParentSessionHidden(sessionId?: string): boolean {
    if (!sessionId || sessionId === "default") return false;
    const sessions = this.kernel.services.tryGet<{
      getSession?(id: string):
        | { readonly status?: string; readonly archived?: boolean; readonly parentSessionId?: string }
        | undefined;
    }>("sessions");
    if (!sessions || typeof sessions.getSession !== "function") return false;
    const visited = new Set<string>();
    let cur: string | undefined = sessionId;
    while (cur && !visited.has(cur) && visited.size < 12) {
      visited.add(cur);
      const summary = sessions.getSession(cur);
      if (!summary) break;
      if (summary.status === "disposed" || summary.archived === true) {
        return true;
      }
      cur = summary.parentSessionId;
    }
    return false;
  }

  listRuns(options?: { readonly includeArchived?: boolean }): readonly TeamRun[] {
    const includeArchived = options?.includeArchived === true;
    return Array.from(this.runs.values())
      .filter((r) => includeArchived || !this.isParentSessionHidden(r.parentSessionId))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  getRun(id: string): TeamRun | undefined {
    return this.runs.get(id);
  }

  async startRun(options: {
    readonly cwd: string;
    readonly goal: string;
    readonly flowId?: string;
    readonly parentSessionId?: string;
    readonly autoDispatch?: boolean;
  }): Promise<TeamRun> {
    const flowId = options.flowId?.trim() || "code-review-test";
    const flow = this.listFlows().find((f) => f.id === flowId);
    if (!flow) {
      throw new Error(
        `Unknown team flow "${flowId}". Available: ${this.listFlows().map((f) => f.id).join(", ")}`,
      );
    }
    if (flow.steps.length === 0) {
      throw new Error(`Team flow "${flowId}" has no steps`);
    }

    const now = Date.now();
    const id = `team_${crypto.randomUUID().slice(0, 8)}`;
    const steps: TeamStepState[] = flow.steps.map((s, idx) => ({
      id: s.id,
      label: s.label,
      kind: s.kind,
      ...(s.role ? { role: s.role } : {}),
      ...(s.gateKind ? { gateKind: s.gateKind } : {}),
      status: idx === 0 ? "running" : "pending",
      ...(idx === 0 ? { startedAt: now } : {}),
    }));

    const first = steps[0]!;
    let run: TeamRun = {
      id,
      flowId: flow.id,
      cwd: options.cwd,
      goal: options.goal,
      ...(options.parentSessionId
        ? { parentSessionId: options.parentSessionId }
        : {}),
      ...(options.autoDispatch ? { autoDispatch: true } : {}),
      agentIds: [],
      status: first.kind === "gate" ? "waiting_gate" : "running",
      currentStepIndex: 0,
      steps,
      createdAt: now,
      updatedAt: now,
    };

    await this.persistRun(run);
    if (options.autoDispatch && first.kind === "role") {
      run = await this.dispatchRoleStep(run, 0);
    }
    return this.maybeRunAutoGate(run);
  }

  private async dispatchRoleStep(
    run: TeamRun,
    stepIndex: number,
  ): Promise<TeamRun> {
    const step = run.steps[stepIndex];
    if (step?.kind !== "role") return run;
    const agents = this.kernel.services.tryGet<AgentService>("agents");
    if (!agents) return run;

    const roleDef = step.role
      ? this.listRoles(run.cwd).find((r) => r.id === step.role)
      : undefined;
    const prompt = [
      `Flow Template: ${run.flowId} (run ${run.id})`,
      `Team Goal: ${run.goal}`,
      `Step: ${step.label} (${step.id})`,
      roleDef ? `Role Guidance: ${roleDef.systemPrompt}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const effortMap: Record<SubagentEffort, "lo" | "med" | "hi"> = {
      low: "lo",
      medium: "med",
      high: "hi",
    };

    const batch = await agents.spawn({
      parentSessionId: run.parentSessionId ?? "default",
      cwd: run.cwd,
      context: `Team Flow Run: ${run.id} (${run.flowId})\nGoal: ${run.goal}`,
      tasks: [
        {
          ...(step.role ? { agent: step.role } : {}),
          name: `${run.flowId}-${step.id}`,
          task: prompt,
          ...(roleDef?.effort ? { effort: effortMap[roleDef.effort] } : {}),
          ...(roleDef?.permissionMode
            ? { permissionMode: roleDef.permissionMode }
            : {}),
        },
      ],
    });

    const spawned = batch.agents[0];
    if (!spawned) return run;

    const nextSteps = run.steps.map((s, i) =>
      i === stepIndex
        ? {
            ...s,
            agentId: spawned.id,
            ...(spawned.childSessionId
              ? { childSessionId: spawned.childSessionId }
              : {}),
          }
        : s,
    );
    const prevIds = run.agentIds ?? [];
    const nextAgentIds = prevIds.includes(spawned.id)
      ? prevIds
      : [...prevIds, spawned.id];
    const updated: TeamRun = {
      ...run,
      agentIds: nextAgentIds,
      steps: nextSteps,
      updatedAt: Date.now(),
    };
    await this.persistRun(updated);
    return updated;
  }

  private async maybeRunAutoGate(run: TeamRun): Promise<TeamRun> {
    const step = run.steps[run.currentStepIndex];
    if (step?.kind !== "gate" || !step.gateKind) {
      return run;
    }
    const evaluators =
      this.kernel.contributions.getAll<TeamGateEvaluator>(GATE_EXTENSION_POINT);
    const evaluator = evaluators.find((e) => e.kind === step.gateKind);
    if (!evaluator) {
      return run;
    }
    const verdict = await evaluator.evaluate({ run, step });
    if (verdict.passed) {
      return this.passGate(run.id, step.id, verdict.reason ?? "Auto gate passed");
    }
    return this.blockGate(run.id, step.id, verdict.reason ?? "Auto gate blocked");
  }

  async advanceStep(
    runId: string,
    summary?: string,
  ): Promise<TeamRun> {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new Error(`Team run "${runId}" not found`);
    }
    if (existing.status === "completed" || existing.status === "aborted") {
      return existing;
    }
    const idx = existing.currentStepIndex;
    const current = existing.steps[idx];
    if (!current) return existing;
    if (current.kind === "gate") {
      throw new Error(
        `Step "${current.id}" is a gate; use team.gate.pass or team.gate.block`,
      );
    }

    const now = Date.now();
    const nextIdx = idx + 1;
    const nextSteps = existing.steps.map((s, i) => {
      if (i === idx) {
        return {
          ...s,
          status: "passed" as const,
          ...(summary ? { summary } : {}),
          endedAt: now,
        };
      }
      if (i === nextIdx) {
        return {
          ...s,
          status: "running" as const,
          startedAt: now,
        };
      }
      return s;
    });

    const nextStep = nextSteps[nextIdx];
    const nextStatus: TeamRunStatus = !nextStep
      ? "completed"
      : nextStep.kind === "gate"
        ? "waiting_gate"
        : "running";

    let updated: TeamRun = {
      ...existing,
      status: nextStatus,
      currentStepIndex: nextStep ? nextIdx : idx,
      steps: nextSteps,
      updatedAt: now,
    };

    await this.persistRun(updated);
    if (updated.autoDispatch && nextStep?.kind === "role") {
      updated = await this.dispatchRoleStep(updated, nextIdx);
    }
    return this.maybeRunAutoGate(updated);
  }

  async passGate(
    runId: string,
    stepId: string,
    reason?: string,
  ): Promise<TeamRun> {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new Error(`Team run "${runId}" not found`);
    }
    const idx = existing.steps.findIndex((s) => s.id === stepId);
    if (idx === -1) {
      throw new Error(`Step "${stepId}" not found in team run "${runId}"`);
    }
    const target = existing.steps[idx]!;
    if (target.kind !== "gate") {
      throw new Error(`Step "${stepId}" is not a gate`);
    }

    const now = Date.now();
    const nextIdx = idx + 1;
    const nextSteps = existing.steps.map((s, i) => {
      if (i === idx) {
        return {
          ...s,
          status: "passed" as const,
          ...(reason ? { reason } : {}),
          endedAt: now,
        };
      }
      if (i === nextIdx && s.status === "pending") {
        return {
          ...s,
          status: "running" as const,
          startedAt: now,
        };
      }
      return s;
    });

    const nextStep = nextSteps[nextIdx];
    const nextStatus: TeamRunStatus = !nextStep
      ? "completed"
      : nextStep.kind === "gate"
        ? "waiting_gate"
        : "running";

    let updated: TeamRun = {
      ...existing,
      status: nextStatus,
      currentStepIndex: nextStep ? nextIdx : idx,
      steps: nextSteps,
      updatedAt: now,
    };

    await this.persistRun(updated);
    this.kernel.events.emit(TEAM_GATE_UPDATED_TOPIC, {
      runId,
      stepId,
      status: "passed",
      ...(reason ? { reason } : {}),
    });
    if (updated.autoDispatch && nextStep?.kind === "role") {
      updated = await this.dispatchRoleStep(updated, nextIdx);
    }
    return this.maybeRunAutoGate(updated);
  }

  async blockGate(
    runId: string,
    stepId: string,
    reason?: string,
  ): Promise<TeamRun> {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new Error(`Team run "${runId}" not found`);
    }
    const idx = existing.steps.findIndex((s) => s.id === stepId);
    if (idx === -1) {
      throw new Error(`Step "${stepId}" not found in team run "${runId}"`);
    }
    const target = existing.steps[idx]!;
    if (target.kind !== "gate") {
      throw new Error(`Step "${stepId}" is not a gate`);
    }

    const now = Date.now();
    const nextSteps = existing.steps.map((s, i) =>
      i === idx
        ? {
            ...s,
            status: "blocked" as const,
            ...(reason ? { reason } : {}),
            endedAt: now,
          }
        : s,
    );

    const updated: TeamRun = {
      ...existing,
      status: "blocked",
      currentStepIndex: idx,
      steps: nextSteps,
      updatedAt: now,
    };

    await this.persistRun(updated);
    this.kernel.events.emit(TEAM_GATE_UPDATED_TOPIC, {
      runId,
      stepId,
      status: "blocked",
      ...(reason ? { reason } : {}),
    });
    return updated;
  }

  async abortRun(runId: string): Promise<TeamRun> {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new Error(`Team run "${runId}" not found`);
    }
    const agents = this.kernel.services.tryGet<AgentService>("agents");
    if (agents) {
      for (const s of existing.steps) {
        if (s.status === "running" && s.agentId) {
          await agents
            .stop(s.agentId, {
              by: "system",
              trigger: "team_stop",
              reason: "团队会话停止，系统自动停止队员",
            })
            .catch(() => {});
        }
      }
    }
    const now = Date.now();
    const nextSteps = existing.steps.map((s) =>
      s.status === "pending" || s.status === "running"
        ? { ...s, status: "skipped" as const, endedAt: now }
        : s,
    );
    const updated: TeamRun = {
      ...existing,
      status: "aborted",
      steps: nextSteps,
      updatedAt: now,
    };
    await this.persistRun(updated);
    return updated;
  }
}
