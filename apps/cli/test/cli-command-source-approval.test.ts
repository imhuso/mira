import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CoreRpcRouter,
  MiraConfigStore,
  ModelService,
  SessionService,
} from "@mira/app";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeSession,
} from "@mira/runtime-api";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { runCli } from "../src/cli-runner.ts";
import { startCoreWsServer } from "../src/ws-server.ts";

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

async function createHeadlessFactory(tmpDir: string) {
  const kernel = createKernel();
  const stub = createStubRuntime();
  kernel.contributions.add(RUNTIME_POINT, stub, "stub");
  kernel.services.register("runtime", stub);
  const configStore = new MiraConfigStore(path.join(tmpDir, "config.yml"));
  configStore.write({ runtime: "stub" });
  const models = new ModelService(kernel, { configStore });
  const sessions = new SessionService(kernel);
  const router = new CoreRpcRouter(kernel, sessions, models, undefined, {
    headless: true,
  });
  await kernel.reconcile();
  return {
    router,
    async dispose() {
      router.automations.dispose();
      await sessions.disposeAll();
      models.dispose();
      await kernel.dispose();
    },
  };
}

function createArgs(tmpDir: string): string[] {
  return [
    "automation",
    "create",
    "--json",
    "--name",
    "CommandSource",
    "--manual",
    "--cwd",
    tmpDir,
    "--source",
    "command",
    "--sourceConfig",
    JSON.stringify({ script: "check.ts" }),
    "--notify",
    "hi",
  ];
}

interface RpcReply {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

interface RpcCall {
  method: string;
  params: Record<string, unknown>;
}

/** Sends calls sequentially over one authenticated WS connection; `next` sees prior replies. */
async function wsCalls(
  server: { wsUrl: string; token: string },
  next: (prev: readonly RpcReply[]) => RpcCall | undefined,
): Promise<RpcReply[]> {
  const ws = new WebSocket(server.wsUrl, { headers: { Authorization: `Bearer ${server.token}` } });
  const replies: RpcReply[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      const sendNext = () => {
        const call = next(replies);
        if (!call) {
          resolve();
          return;
        }
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: replies.length + 1, ...call }));
      };
      ws.once("open", sendNext);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as RpcReply;
        if (msg.id === undefined) return; // event notification
        replies.push(msg);
        sendNext();
      });
      ws.once("error", reject);
    });
  } finally {
    ws.close();
  }
  return replies;
}

// Command sources need the macOS sandbox; automation-command-source.test.ts covers the refusal elsewhere.
describe.runIf(process.platform === "darwin")("CLI & WS command automation source approval", () => {
  const headlessIo = (core: Awaited<ReturnType<typeof createHeadlessFactory>>) => ({
    dispatch: (m: string, p: Record<string, unknown>) => core.router.dispatch(m, p),
    dispose: async () => {},
  });

  it("CLI create from the user's terminal approves and locks sha256", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-cli-cmd-ok-"));
    fs.writeFileSync(path.join(tmpDir, "check.ts"), "// ok\n", "utf8");
    const core = await createHeadlessFactory(tmpDir);
    const prevSession = process.env.MIRA_SESSION_ID;
    const prevAgent = process.env.MIRA_AGENT_SESSION_ID;
    delete process.env.MIRA_SESSION_ID;
    delete process.env.MIRA_AGENT_SESSION_ID;
    try {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCli(createArgs(tmpDir), {
        runFilePath: path.join(tmpDir, "nonexistent-core.json"),
        io: { stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) },
        startHeadlessCore: async () => headlessIo(core),
      });
      expect(code).toBe(0);
      expect(stderr.join("\n")).toContain(fs.realpathSync(path.join(tmpDir, "check.ts")));
      const created = JSON.parse(stdout.join("\n")) as {
        id: string;
        source?: { config?: { sha256?: string } };
      };
      expect(created.id).toMatch(/^auto_/);
      expect(created.source?.config?.sha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      if (prevSession === undefined) delete process.env.MIRA_SESSION_ID;
      else process.env.MIRA_SESSION_ID = prevSession;
      if (prevAgent === undefined) delete process.env.MIRA_AGENT_SESSION_ID;
      else process.env.MIRA_AGENT_SESSION_ID = prevAgent;
      await core.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("CLI create from an agent session is refused without creating anything", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-cli-cmd-agent-"));
    fs.writeFileSync(path.join(tmpDir, "check.ts"), "// ok\n", "utf8");
    const core = await createHeadlessFactory(tmpDir);
    const prevSession = process.env.MIRA_SESSION_ID;
    process.env.MIRA_SESSION_ID = "sess_agent";
    try {
      const stderr: string[] = [];
      const code = await runCli(createArgs(tmpDir), {
        runFilePath: path.join(tmpDir, "nonexistent-core.json"),
        io: { stdout: () => {}, stderr: (l) => stderr.push(l) },
        startHeadlessCore: async () => headlessIo(core),
      });
      expect(code).not.toBe(0);
      expect(stderr.join("\n")).toContain("代理会话内的调用已拒绝");
      expect(core.router.automations.list()).toHaveLength(0);
    } finally {
      if (prevSession === undefined) delete process.env.MIRA_SESSION_ID;
      else process.env.MIRA_SESSION_ID = prevSession;
      await core.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("WS callers cannot create with a forged or unconfirmed id", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ws-cmd-deny-"));
    fs.writeFileSync(path.join(tmpDir, "check.ts"), "// ok\n", "utf8");
    const core = await createHeadlessFactory(tmpDir);
    const server = await startCoreWsServer(core.router, { host: "127.0.0.1", port: 0 });
    const createParams = (approvalRequestId: unknown) => ({
      name: "WS",
      manual: true,
      cwd: tmpDir,
      source: "command",
      sourceConfig: { script: "check.ts" },
      approvalRequestId,
      notify: "hi",
    });
    try {
      const replies = await wsCalls(server, (prev) => {
        const requestId = prev[1]?.result?.approvalRequestId;
        switch (prev.length) {
          case 0:
            return { method: "automation.create", params: createParams("cmdapr_forged") };
          case 1:
            return {
              method: "automation.requestCommandApproval",
              params: { sourceConfig: { script: "check.ts" }, cwd: tmpDir },
            };
          case 2:
            return { method: "automation.create", params: createParams(requestId) };
          default:
            return undefined;
        }
      });
      expect(replies[0]?.error?.message).toMatch(/invalid or expired/i);
      expect(replies[1]?.result?.status).toBe("pending");
      expect(replies[2]?.error?.message).toMatch(/not approved/i);
      expect(core.router.automations.list()).toHaveLength(0);
    } finally {
      await server.close();
      await core.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
