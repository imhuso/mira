import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CoreRpcRouter, MiraConfigStore, ModelService, SessionService } from "@mira/app";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  Decision,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli-runner.ts";

function createStubRuntime(): AgentRuntime {
  const caps: RuntimeCapabilities = {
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
    listModels: false,
    modelSwitchInTurn: false,
    permissionModes: ["review", "default", "auto", "turbo"],
    inProcessTools: true,
    builtinToolsOverridable: true,
  };
  return {
    id: "stub",
    capabilities: () => caps,
    supportedApis: () => [],
    async listModels(): Promise<readonly ModelInfo[]> {
      return [{ id: "stub-model", name: "Stub", provider: "stub", contextWindow: 8192 }];
    },
    async createSession(): Promise<RuntimeSession> {
      return {
        ref: { runtimeId: "stub", sessionId: "stub-1" },
        async *prompt(): AsyncIterable<RuntimeEvent> {
          yield { type: "turn.end", reason: "done" };
        },
        async abort() {},
        async respond() {},
        async setModel() {},
        async dispose() {},
      };
    },
    async resumeSession(): Promise<RuntimeSession> {
      throw new Error("not implemented");
    },
  };
}

const MERGE_CARD_DETAIL = {
  kind: "merge-approval",
  userOnly: true,
  ruleId: "merge-gate.high-risk",
  repo: "acme/app",
  prNumber: 42,
  headSha: "a".repeat(40),
  rules: ["敏感路径：.env"],
  htmlUrl: "https://github.com/acme/app/pull/42",
  summary: "改动了 .env",
} as const;

const ENV_KEYS = ["MIRA_SESSION_ID", "MIRA_AGENT_SESSION_ID"] as const;

async function withCore(
  body: (ctx: {
    sessions: SessionService;
    cli: (argv: readonly string[], env: Partial<Record<(typeof ENV_KEYS)[number], string>>) => Promise<{ code: number; stderr: string }>;
    tmpDir: string;
  }) => Promise<void>,
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-cli-merge-approval-"));
  const kernel = createKernel();
  const stub = createStubRuntime();
  kernel.contributions.add(RUNTIME_POINT, stub, "stub");
  kernel.services.register("runtime", stub);
  const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
  configStore.write({ runtime: "stub" });
  const models = new ModelService(kernel, { configStore });
  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, models, undefined, { headless: true });
  Object.assign(router.models, { assertModelAvailable: async () => {}, recordRecentModel: () => {} });
  await kernel.reconcile();
  const cli = async (argv: readonly string[], env: Partial<Record<(typeof ENV_KEYS)[number], string>>) => {
    const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
    for (const k of ENV_KEYS) process.env[k] = env[k] ?? "";
    const stderr: string[] = [];
    try {
      const code = await runCli(argv, {
        runFilePath: path.join(tmpDir, "nonexistent-core.json"),
        allowHeadlessSessionFallback: true,
        io: { stdout: () => {}, stderr: (l) => stderr.push(l) },
        startHeadlessCore: async () => ({
          dispatch: (m, p) => router.dispatch(m, p),
          dispose: async () => {},
        }),
      });
      return { code, stderr: stderr.join("\n") };
    } finally {
      for (const [k, v] of saved) process.env[k] = v ?? "";
    }
  };
  try {
    await body({ sessions, cli, tmpDir });
  } finally {
    router.automations.dispose();
    await sessions.disposeAll();
    models.dispose();
    await kernel.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("CLI session.respond on a user-only merge card", () => {
  it("refuses allow from an agent session shell and keeps the card pending", async () => {
    await withCore(async ({ sessions, cli, tmpDir }) => {
      const s = await sessions.createSession({ cwd: tmpDir, model: { provider: "stub", id: "stub-model" } });
      let decided: Decision | undefined;
      const pending = sessions
        .requestInteractiveApproval(s.id, { action: "合并 PR #42", detail: MERGE_CARD_DETAIL })
        .then((d) => {
          decided = d;
        });
      const [card] = sessions.listPendingApprovals(s.id);
      expect(card).toBeDefined();
      const argv = ["session", "respond", s.id, card!.id, "--kind", "allow"];

      const fromAgent = await cli(argv, { MIRA_SESSION_ID: s.id });
      expect(fromAgent.code).toBe(1);
      expect(fromAgent.stderr).toContain("只能由你本人");
      expect(sessions.listPendingApprovals(s.id).map((r) => r.id)).toEqual([card!.id]);
      expect(decided).toBeUndefined();

      const fromUser = await cli(argv, {});
      expect(fromUser.code).toBe(0);
      await pending;
      expect(decided).toMatchObject({ kind: "allow" });
    });
  });
});
