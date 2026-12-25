import * as fs from "node:fs";
import * as http from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type { CommandMetadata } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  formatCommandHelp,
  formatDomainHelp,
  formatHumanOutput,
  parseCommandArgs,
  resolveCliLocalPath,
  runCli,
} from "../src/cli-runner.ts";
import { writeCoreRunFile } from "../src/run-file.ts";

function makeStubCommands(): readonly CommandMetadata[] {
  return [
    {
      id: "demo.with-shell-cwd",
      domain: "demo",
      action: "with-shell-cwd",
      description: "Command opting into caller shell cwd injection",
      positionalArgs: ["prNumber"],
      cwdFromShell: true,
      inputSchema: {
        type: "object",
        properties: {
          prNumber: { type: "integer" },
          cwd: { type: "string" },
        },
      },
    },
    {
      id: "demo.without-shell-cwd",
      domain: "demo",
      action: "without-shell-cwd",
      description: "Regular command without cwdFromShell",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
        },
      },
    },
    {
      id: "context.list",
      domain: "context",
      action: "list",
      description: "Existing context.list command",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string" },
        },
      },
    },
  ];
}

async function dispatchThroughCli(argv: readonly string[]): Promise<{
  readonly code: number;
  readonly calls: Array<{ readonly method: string; readonly params: unknown }>;
}> {
  const calls: Array<{ readonly method: string; readonly params: unknown }> = [];
  const commands = makeStubCommands();
  const code = await runCli(argv, {
    runFilePath: join(tmpdir(), `mira-nonexistent-run-${Date.now()}-${Math.random()}.json`),
    io: { stdout: () => {}, stderr: () => {} },
    startHeadlessCore: async () => ({
      async dispatch(method: string, params?: unknown) {
        if (method === "commands.list") {
          return commands;
        }
        calls.push({ method, params });
        return { ok: true };
      },
      async dispose() {},
    }),
  });
  return { code, calls };
}

describe("cli-runner cwdFromShell injection", () => {
  it("injects process.cwd() when cwdFromShell is true and --cwd is omitted", async () => {
    const { code, calls } = await dispatchThroughCli([
      "demo",
      "with-shell-cwd",
      "42",
      "--json",
    ]);
    expect(code).toBe(0);
    expect(calls).toEqual([
      {
        method: "demo.with-shell-cwd",
        params: { prNumber: 42, cwd: process.cwd() },
      },
    ]);
  });

  it("preserves explicit --cwd when cwdFromShell is true", async () => {
    const { code, calls } = await dispatchThroughCli([
      "demo",
      "with-shell-cwd",
      "42",
      "--cwd",
      "/explicit/repo/path",
      "--json",
    ]);
    expect(code).toBe(0);
    expect(calls).toEqual([
      {
        method: "demo.with-shell-cwd",
        params: { prNumber: 42, cwd: "/explicit/repo/path" },
      },
    ]);
  });

  it("does not inject cwd for commands without cwdFromShell", async () => {
    const { code, calls } = await dispatchThroughCli([
      "demo",
      "without-shell-cwd",
      "--json",
    ]);
    expect(code).toBe(0);
    expect(calls).toEqual([
      {
        method: "demo.without-shell-cwd",
        params: {},
      },
    ]);
  });

  it("keeps existing context.list cwd injection behavior unchanged", async () => {
    const { code, calls } = await dispatchThroughCli([
      "context",
      "list",
      "--json",
    ]);
    expect(code).toBe(0);
    expect(calls).toEqual([
      {
        method: "context.list",
        params: { cwd: process.cwd() },
      },
    ]);
  });
});

describe("cli-runner forwards the invoking agent session", () => {
  const evaluateCmd: CommandMetadata = {
    id: "github.merge-gate",
    domain: "github",
    action: "merge-gate",
    description: "evaluate",
    positionalArgs: ["prNumber"],
    inputSchema: { type: "object", properties: { prNumber: { type: "integer" } } },
  };
  const requestCmd: CommandMetadata = {
    id: "github.merge-gate.request",
    domain: "github",
    action: "merge-gate.request",
    description: "request",
    positionalArgs: ["prNumbers"],
    inputSchema: { type: "object", properties: { prNumbers: { type: "array", items: { type: "integer" } } } },
  };
  const respondCmd: CommandMetadata = {
    id: "session.respond",
    domain: "session",
    action: "respond",
    description: "respond",
    positionalArgs: ["sessionId", "requestId"],
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, requestId: { type: "string" }, kind: { type: "string" } },
    },
  };
  const ENV_KEYS = ["MIRA_SESSION_ID", "MIRA_AGENT_SESSION_ID"] as const;
  async function run(env: Partial<Record<(typeof ENV_KEYS)[number], string>>, argv: readonly string[]) {
    const calls: Array<{ method: string; params: unknown }> = [];
    const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const);
    for (const k of ENV_KEYS) process.env[k] = env[k] ?? "";
    try {
      const code = await runCli(argv, {
        runFilePath: join(tmpdir(), `mira-nonexistent-run-${Date.now()}-${Math.random()}.json`),
        allowHeadlessSessionFallback: true,
        io: { stdout: () => {}, stderr: () => {} },
        startHeadlessCore: async () => ({
          async dispatch(method: string, params?: unknown) {
            if (method === "commands.list") return [evaluateCmd, requestCmd, respondCmd];
            calls.push({ method, params });
            return { ok: true };
          },
          async dispose() {},
        }),
      });
      return { code, calls };
    } finally {
      for (const [k, v] of saved) process.env[k] = v ?? "";
    }
  }

  it("lets an agent session request several PRs at once, tagged with its session id", async () => {
    const { code, calls } = await run({ MIRA_SESSION_ID: "sess_agent" }, ["github", "merge-gate", "request", "331", "334"]);
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: "github.merge-gate.request",
      params: { prNumbers: [331, 334], invokerSessionId: "sess_agent" },
    });
  });

  it("tags github.merge-gate with invokerSessionId when invoked from an agent session", async () => {
    const { code, calls } = await run({ MIRA_SESSION_ID: "sess_agent" }, ["github", "merge-gate", "3138"]);
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      method: "github.merge-gate",
      params: { prNumber: 3138, invokerSessionId: "sess_agent" },
    });
  });

  it("tags session.respond from an agent shell and leaves a user's own terminal untagged", async () => {
    const agent = await run({ MIRA_AGENT_SESSION_ID: "sess_sub" }, ["session", "respond", "s1", "appr_1", "--kind", "allow"]);
    expect(agent.calls[0]?.params).toMatchObject({ sessionId: "s1", requestId: "appr_1", invokerSessionId: "sess_sub" });
    const user = await run({}, ["session", "respond", "s1", "appr_1", "--kind", "allow"]);
    expect(user.code).toBe(0);
    expect(user.calls[0]?.params).not.toHaveProperty("invokerSessionId");
  });
});

describe("cli-runner external autopilot suggestion", () => {
  const issueStartCmd: CommandMetadata = {
    id: "issue.start",
    domain: "issue",
    action: "start",
    description: "start",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" } },
        id: { type: "string" },
        cwd: { type: "string" },
      },
    },
  };
  const startCmd: CommandMetadata = {
    id: "github.start",
    domain: "github",
    action: "start",
    description: "start",
    positionalArgs: ["number"],
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: { type: "integer" },
        cwd: { type: "string" },
      },
    },
  };
  const startBatchCmd: CommandMetadata = {
    id: "github.start-batch",
    domain: "github",
    action: "start-batch",
    description: "start batch",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        numbers: { type: "string" },
        cwd: { type: "string" },
      },
    },
  };
  const ENV_KEYS = ["MIRA_SESSION_ID", "MIRA_AGENT_SESSION_ID"] as const;

  async function run(
    env: Partial<Record<(typeof ENV_KEYS)[number], string>>,
    argv: readonly string[],
    result: unknown = { ok: true },
  ): Promise<{
    readonly code: number;
    readonly calls: Array<{ readonly method: string; readonly params: unknown }>;
    readonly stdout: string;
  }> {
    const calls: Array<{ readonly method: string; readonly params: unknown }> = [];
    let stdout = "";
    const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
    for (const key of ENV_KEYS) process.env[key] = env[key] ?? "";
    try {
      const code = await runCli(argv, {
        runFilePath: join(tmpdir(), `mira-nonexistent-run-${Date.now()}-${Math.random()}.json`),
        io: {
          stdout: (chunk: string) => {
            stdout += chunk;
          },
          stderr: () => {},
        },
        startHeadlessCore: async () => ({
          async dispatch(method: string, params?: unknown) {
            if (method === "commands.list") return [issueStartCmd, startCmd, startBatchCmd];
            calls.push({ method, params });
            return result;
          },
          async dispose() {},
        }),
      });
      return { code, calls, stdout };
    } finally {
      for (const [key, value] of saved) process.env[key] = value ?? "";
    }
  }

  it("marks issue.start and legacy github starts as external only outside a Mira session", async () => {
    const issue = await run({}, [
      "issue",
      "start",
      "--ids",
      "local:12,local:15",
      "--cwd",
      "/tmp/project",
      "--json",
    ]);
    expect(issue.code).toBe(0);
    expect(issue.calls[0]).toEqual({
      method: "issue.start",
      params: {
        ids: ["local:12", "local:15"],
        cwd: "/tmp/project",
        externalCaller: true,
      },
    });

    const single = await run({}, [
      "github",
      "start",
      "12",
      "--cwd",
      "/tmp/project",
      "--json",
    ]);
    expect(single.code).toBe(0);
    expect(single.calls[0]).toEqual({
      method: "github.start",
      params: { number: 12, cwd: "/tmp/project", externalCaller: true },
    });

    const batch = await run({}, [
      "github",
      "start-batch",
      "--numbers",
      "12,15",
      "--cwd",
      "/tmp/project",
      "--json",
    ]);
    expect(batch.code).toBe(0);
    expect(batch.calls[0]).toMatchObject({
      method: "github.start-batch",
      params: { externalCaller: true },
    });

    for (const env of [
      { MIRA_SESSION_ID: "sess_agent" },
      { MIRA_AGENT_SESSION_ID: "sess_sub" },
    ]) {
      const issueInside = await run(env, [
        "issue",
        "start",
        "--ids",
        "local:12",
        "--cwd",
        "/tmp/project",
        "--json",
      ]);
      expect(issueInside.code).toBe(0);
      expect(issueInside.calls[0]?.params).not.toHaveProperty("externalCaller");
      const inside = await run(env, [
        "github",
        "start",
        "12",
        "--cwd",
        "/tmp/project",
        "--json",
      ]);
      expect(inside.code).toBe(0);
      expect(inside.calls[0]?.params).not.toHaveProperty("externalCaller");
    }
  });

  it("appends one hint line in human output and keeps JSON structured", async () => {
    const command = "mira autopilot start --cwd /tmp/project --numbers 12";
    const message =
      `Ask the user whether Mira should manage this project with autopilot ` +
      `(Mira answers session questions, merges and archives completed work, and advances batches automatically; ` +
      `high-risk operations still require the user). Execute \`${command}\` only if the user agrees.`;
    const result = {
      ok: true,
      sessionId: "sess-12",
      autopilotSuggestion: { message, command },
    };

    const human = await run(
      {},
      ["github", "start", "12", "--cwd", "/tmp/project"],
      result,
    );
    expect(human.code).toBe(0);
    expect(
      human.stdout.split("\n").filter((line) => line.startsWith("Hint:")),
    ).toHaveLength(1);
    expect(human.stdout.endsWith(`\nHint: ${message}`)).toBe(true);

    const json = await run(
      {},
      ["github", "start", "12", "--cwd", "/tmp/project", "--json"],
      result,
    );
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(result);
    expect(json.stdout).not.toContain("Hint:");
  });
});

describe("cli-runner model.provider.login long-running timeout and login-cancel alias", () => {
  it("uses >=630s long RPC timeout for model.provider.login over WebSocket while regular commands time out at defaultRpcTimeoutMs", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "mira-cli-login-timeout-"));
    const runFilePath = join(dir, "core.json");
    const prevTimeout = process.env.MIRA_CLI_RPC_TIMEOUT_MS;
    process.env.MIRA_CLI_RPC_TIMEOUT_MS = "40";

    const commands: CommandMetadata[] = [
      {
        id: "model.provider.login",
        domain: "model",
        action: "provider.login",
        kind: "command",
        description: "Sign in to a runtime model provider",
        positionalArgs: ["providerId"],
        inputSchema: {
          type: "object",
          required: ["providerId"],
          properties: { providerId: { type: "string" } },
        },
      },
      {
        id: "model.provider.loginCancel",
        domain: "model",
        action: "provider.loginCancel",
        aliases: ["provider.login-cancel", "provider.cancel-login"],
        kind: "command",
        description: "Cancel sign-in",
        positionalArgs: ["providerId"],
        inputSchema: {
          type: "object",
          required: ["providerId"],
          properties: { providerId: { type: "string" } },
        },
      },
      {
        id: "model.provider.test",
        domain: "model",
        action: "provider.test",
        kind: "command",
        description: "Test connectivity",
        positionalArgs: ["id"],
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
      },
    ];

    const seenMethods: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server, path: "/ws" });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === "commands.list") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: commands }));
          return;
        }
        seenMethods.push(msg.method);
        if (msg.method === "model.provider.login") {
          // Real TCP/WebSocket integration test: fake timers would freeze loopback socket I/O,
          // so respond after 90ms (> 40ms defaultRpcTimeoutMs) against the platform clock.
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { providerId: msg.params?.providerId, alreadySignedIn: false, modelCount: 4 },
              }),
            );
          }, 90);
          return;
        }
        if (msg.method === "model.provider.loginCancel") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { providerId: msg.params?.providerId, cancelled: true },
            }),
          );
        }
        // model.provider.test intentionally left unanswered to verify 40ms default timeout
      });
    });

    // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      await writeCoreRunFile(
        {
          pid: process.pid,
          host: "127.0.0.1",
          port,
          url: `http://127.0.0.1:${port}`,
          wsUrl: `ws://127.0.0.1:${port}/ws`,
          token: "tok-275",
          startedAt: new Date().toISOString(),
        },
        runFilePath,
      );

      // 1. Short-timeout regular command times out after ~40ms
      const stderrLines: string[] = [];
      const testExit = await runCli(
        ["model", "provider", "test", "openai", "--json"],
        {
          runFilePath,
          noHeadlessFallback: true,
          io: { stdout: () => {}, stderr: (l) => stderrLines.push(l) },
          startHeadlessCore: async () => {
            throw new Error("should not start headless");
          },
        },
      );
      expect(testExit).not.toBe(0);
      expect(stderrLines.join("\n")).toMatch(/timed out after 40ms/i);

      // 2. model.provider.login survives past 40ms using longRpcTimeoutMs (630_000ms)
      const loginOut: string[] = [];
      const loginExit = await runCli(
        ["model", "provider", "login", "google-ai-ultra", "--json"],
        {
          runFilePath,
          noHeadlessFallback: true,
          io: { stdout: (l) => loginOut.push(l), stderr: () => {} },
          startHeadlessCore: async () => {
            throw new Error("should not start headless");
          },
        },
      );
      expect(loginExit).toBe(0);
      expect(JSON.parse(loginOut.join("\n")).providerId).toBe("google-ai-ultra");

      // 3. kebab-case alias `mira model provider login-cancel <id>` dispatches model.provider.loginCancel
      const cancelOut: string[] = [];
      const cancelExit = await runCli(
        ["model", "provider", "login-cancel", "google-ai-ultra", "--json"],
        {
          runFilePath,
          noHeadlessFallback: true,
          io: { stdout: (l) => cancelOut.push(l), stderr: () => {} },
          startHeadlessCore: async () => {
            throw new Error("should not start headless");
          },
        },
      );
      expect(cancelExit).toBe(0);
      expect(JSON.parse(cancelOut.join("\n"))).toEqual({
        providerId: "google-ai-ultra",
        cancelled: true,
      });
      expect(seenMethods).toContain("model.provider.loginCancel");
    } finally {
      if (prevTimeout === undefined) {
        delete process.env.MIRA_CLI_RPC_TIMEOUT_MS;
      } else {
        process.env.MIRA_CLI_RPC_TIMEOUT_MS = prevTimeout;
      }
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caches commands-cache.json across daemon CLI calls and transparently refreshes on unknown hot-reloaded commands", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "mira-cli-cmd-cache-"));
    const runFilePath = join(dir, "core.json");
    const token = "secret-cache-token";
    let commandsListCalls = 0;
    const dynamicCommands: CommandMetadata[] = [
      {
        id: "core.info",
        domain: "core",
        action: "info",
        kind: "query",
        description: "Core info",
        inputSchema: { type: "object", properties: {} },
      },
    ];

    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === "commands.list") {
          commandsListCalls += 1;
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: dynamicCommands }));
          return;
        }
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { method: msg.method, ok: true },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as { port: number }).port;
    await writeCoreRunFile(
      {
        pid: process.pid,
        host: "127.0.0.1",
        port,
        url: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}`,
        token,
        startedAt: "2026-12-10T06:00:00.000Z",
      },
      runFilePath,
    );

    try {
      const invoke = async (argv: readonly string[]) =>
        runCli(argv, {
          runFilePath,
          noHeadlessFallback: true,
          io: { stdout: () => {}, stderr: () => {} },
          startHeadlessCore: async () => {
            throw new Error("should not start headless");
          },
        });

      // Call 1 populates commands-cache.json
      expect(await invoke(["core", "info", "--json"])).toBe(0);
      expect(commandsListCalls).toBe(1);

      // Wait briefly for fire-and-forget cache write
      await new Promise((r) => setTimeout(r, 30));

      // Call 2 hits commands-cache.json without invoking commands.list
      expect(await invoke(["core", "info", "--json"])).toBe(0);
      expect(commandsListCalls).toBe(1);

      // Simulate hot-reloaded external plugin adding a new command
      dynamicCommands.push({
        id: "hotplug.ping",
        domain: "hotplug",
        action: "ping",
        kind: "query",
        description: "Hot-reloaded command",
        inputSchema: { type: "object", properties: {} },
      });

      // Call 3 misses cache, transparently refreshes commands.list once, and succeeds
      expect(await invoke(["hotplug", "ping", "--json"])).toBe(0);
      expect(commandsListCalls).toBe(2);
    } finally {
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cli-runner team rigor lower", () => {
  it("fails fast with a readable error in headless CLI without booting Core", async () => {
    const forms: readonly (readonly string[])[] = [
      ["team", "rigor", "lower", "--to", "standard", "--reason", "docs only"],
      ["team", "rigor", "lower", "request", "--to", "standard", "--reason", "docs only"],
      ["team", "rigor.lower", "--to", "standard", "--reason", "docs only"],
      ["team", "rigor.lower.request", "--to", "standard", "--reason", "docs only"],
    ];

    for (const argv of forms) {
      let headlessBooted = false;
      const stderrLines: string[] = [];
      const code = await runCli(argv, {
        runFilePath: join(tmpdir(), `mira-headless-${Date.now()}-${Math.random()}.json`),
        io: {
          stdout: () => {},
          stderr: (line) => stderrLines.push(line),
        },
        startHeadlessCore: async () => {
          headlessBooted = true;
          throw new Error("should not boot headless Core for rigor lower");
        },
      });
      expect(code).toBe(1);
      expect(headlessBooted).toBe(false);
      expect(stderrLines.join("\n")).toContain("运行中的 Mira Core");
    }
  });

  it("still allows --help for rigor lower in headless CLI", async () => {
    const stdoutLines: string[] = [];
    const code = await runCli(["team", "rigor", "lower", "--help"], {
      runFilePath: join(tmpdir(), `mira-headless-help-${Date.now()}-${Math.random()}.json`),
      io: {
        stdout: (line) => stdoutLines.push(line),
        stderr: () => {},
      },
      startHeadlessCore: async () => ({
        async dispatch(method: string) {
          if (method === "commands.list") {
            return [
              {
                id: "team.rigor.lower.request",
                domain: "team",
                action: "rigor.lower.request",
                aliases: ["rigor.lower"],
                description: "Request rigor lower",
                cwdFromShell: true,
                inputSchema: {
                  type: "object",
                  required: ["to", "reason"],
                  properties: {
                    to: { type: "string" },
                    reason: { type: "string" },
                    cwd: { type: "string" },
                  },
                },
              },
            ] satisfies readonly CommandMetadata[];
          }
          throw new Error(`unexpected dispatch: ${method}`);
        },
        async dispose() {},
      }),
    });
    expect(code).toBe(0);
    expect(stdoutLines.join("\n")).toContain("Request rigor lower");
  });
});

describe("cli-runner session headless fallback guard", () => {
  it("fails fast without booting headless Core for session commands when daemon is unreachable", async () => {
    const forms: readonly (readonly string[])[] = [
      ["session", "list", "--json"],
      ["session", "get", "sess_1", "--json"],
      ["session", "history", "sess_1", "--json"],
      ["session", "recap", "sess_1"],
    ];

    const prevAllow = process.env.MIRA_ALLOW_HEADLESS_SESSION_FALLBACK;
    delete process.env.MIRA_ALLOW_HEADLESS_SESSION_FALLBACK;
    try {
      for (const argv of forms) {
        let headlessBooted = false;
        const stderrLines: string[] = [];
        const code = await runCli(argv, {
          runFilePath: join(tmpdir(), `mira-headless-${Date.now()}-${Math.random()}.json`),
          io: {
            stdout: () => {},
            stderr: (line) => stderrLines.push(line),
          },
          startHeadlessCore: async () => {
            headlessBooted = true;
            throw new Error("should not boot headless Core for session commands");
          },
        });
        expect(code).toBe(1);
        expect(headlessBooted).toBe(false);
        expect(stderrLines.join("\n")).toContain("运行中的 Mira Core");
        expect(stderrLines.join("\n")).toContain("state.sqlite");
      }
    } finally {
      if (prevAllow === undefined) delete process.env.MIRA_ALLOW_HEADLESS_SESSION_FALLBACK;
      else process.env.MIRA_ALLOW_HEADLESS_SESSION_FALLBACK = prevAllow;
    }
  });

  it("still allows session domain help and --help in headless CLI", async () => {
    const sessionListCmd: CommandMetadata = {
      id: "session.list",
      domain: "session",
      action: "list",
      description: "List sessions",
      inputSchema: { type: "object", properties: {} },
    };

    for (const argv of [
      ["session"],
      ["session", "--help"],
      ["session", "list", "--help"],
    ] as const) {
      const stdoutLines: string[] = [];
      const code = await runCli(argv, {
        runFilePath: join(tmpdir(), `mira-headless-help-${Date.now()}-${Math.random()}.json`),
        io: {
          stdout: (line) => stdoutLines.push(line),
          stderr: () => {},
        },
        startHeadlessCore: async () => ({
          async dispatch(method: string) {
            if (method === "commands.list") return [sessionListCmd];
            throw new Error(`unexpected dispatch: ${method}`);
          },
          async dispose() {},
        }),
      });
      expect(code).toBe(0);
      expect(stdoutLines.join("\n")).toContain("List sessions");
    }
  });

  it("allows session headless fallback only when explicitly enabled and respects MIRA_NO_HEADLESS_FALLBACK", async () => {
    const sessionListCmd: CommandMetadata = {
      id: "session.list",
      domain: "session",
      action: "list",
      description: "List sessions",
      inputSchema: { type: "object", properties: {} },
    };
    const prevAllow = process.env.MIRA_ALLOW_HEADLESS_SESSION_FALLBACK;
    const prevDisable = process.env.MIRA_NO_HEADLESS_FALLBACK;
    try {
      process.env.MIRA_ALLOW_HEADLESS_SESSION_FALLBACK = "1";
      delete process.env.MIRA_NO_HEADLESS_FALLBACK;
      const stdoutLines: string[] = [];
      const okCode = await runCli(["session", "list", "--json"], {
        runFilePath: join(tmpdir(), `mira-headless-allow-${Date.now()}-${Math.random()}.json`),
        io: {
          stdout: (line) => stdoutLines.push(line),
          stderr: () => {},
        },
        startHeadlessCore: async () => ({
          async dispatch(method: string) {
            if (method === "commands.list") return [sessionListCmd];
            if (method === "session.list") return [];
            throw new Error(`unexpected dispatch: ${method}`);
          },
          async dispose() {},
        }),
      });
      expect(okCode).toBe(0);
      expect(JSON.parse(stdoutLines.join("\n"))).toEqual([]);

      // MIRA_NO_HEADLESS_FALLBACK=1 still wins over MIRA_ALLOW_HEADLESS_SESSION_FALLBACK=1
      process.env.MIRA_NO_HEADLESS_FALLBACK = "1";
      const stderrLines: string[] = [];
      const deniedCode = await runCli(["session", "list", "--json"], {
        runFilePath: join(tmpdir(), `mira-headless-deny-${Date.now()}-${Math.random()}.json`),
        io: {
          stdout: () => {},
          stderr: (line) => stderrLines.push(line),
        },
        startHeadlessCore: async () => {
          throw new Error("should not boot when MIRA_NO_HEADLESS_FALLBACK=1");
        },
      });
      expect(deniedCode).toBe(1);
      expect(stderrLines.join("\n")).toContain("headless fallback is disabled");
    } finally {
      if (prevAllow === undefined) delete process.env.MIRA_ALLOW_HEADLESS_SESSION_FALLBACK;
      else process.env.MIRA_ALLOW_HEADLESS_SESSION_FALLBACK = prevAllow;
      if (prevDisable === undefined) delete process.env.MIRA_NO_HEADLESS_FALLBACK;
      else process.env.MIRA_NO_HEADLESS_FALLBACK = prevDisable;
    }
  });
});

describe("cli-runner team rigor lower (continued)", () => {

  it("does not block other team commands like team rigor get/check in headless CLI", async () => {
    const otherCommands: readonly CommandMetadata[] = [
      {
        id: "team.rigor.get",
        domain: "team",
        action: "rigor.get",
        aliases: ["rigor"],
        description: "Get rigor status",
        cwdFromShell: true,
        inputSchema: { type: "object", properties: { cwd: { type: "string" } } },
      },
      {
        id: "team.rigor.check",
        domain: "team",
        action: "rigor.check",
        description: "Check rigor readiness",
        cwdFromShell: true,
        inputSchema: { type: "object", properties: { cwd: { type: "string" } } },
      },
    ];

    for (const [argv, expectedMethod] of [
      [["team", "rigor", "get", "--json"], "team.rigor.get"],
      [["team", "rigor", "check", "--json"], "team.rigor.check"],
    ] as const) {
      let headlessBooted = false;
      const dispatched: string[] = [];
      const code = await runCli(argv, {
        runFilePath: join(tmpdir(), `mira-headless-other-${Date.now()}-${Math.random()}.json`),
        io: { stdout: () => {}, stderr: () => {} },
        startHeadlessCore: async () => {
          headlessBooted = true;
          return {
            async dispatch(method: string) {
              if (method === "commands.list") {
                return otherCommands;
              }
              dispatched.push(method);
              return { ok: true };
            },
            async dispose() {},
          };
        },
      });
      expect(code).toBe(0);
      expect(headlessBooted).toBe(true);
      expect(dispatched).toEqual([expectedMethod]);
    }
  });

  it("passes shellCwd instead of cwd when --cwd is omitted on rigor commands", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "mira-cli-rigor-"));
    const runFilePath = join(dir, "core.json");
    const received: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const rigorCommands: readonly CommandMetadata[] = [
      {
        id: "team.rigor.lower.request",
        domain: "team",
        action: "rigor.lower.request",
        aliases: ["rigor.lower"],
        description: "Request rigor lower",
        cwdFromShell: true,
        inputSchema: {
          type: "object",
          required: ["to", "reason"],
          properties: {
            session: { type: "string" },
            to: { type: "string" },
            reason: { type: "string" },
            cwd: { type: "string" },
          },
        },
      },
      {
        id: "team.rigor.get",
        domain: "team",
        action: "rigor.get",
        aliases: ["rigor"],
        description: "Get rigor status",
        cwdFromShell: true,
        inputSchema: {
          type: "object",
          properties: {
            session: { type: "string" },
            cwd: { type: "string" },
          },
        },
      },
      {
        id: "team.rigor.check",
        domain: "team",
        action: "rigor.check",
        description: "Check rigor readiness",
        cwdFromShell: true,
        inputSchema: {
          type: "object",
          properties: {
            session: { type: "string" },
            cwd: { type: "string" },
          },
        },
      },
    ];

    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === "commands.list") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: rigorCommands }));
          return;
        }
        received.push({ method: msg.method, params: msg.params });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (server.address() as { port: number }).port;
    await writeCoreRunFile(
      {
        pid: process.pid,
        host: "127.0.0.1",
        port,
        url: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}`,
        token: "tok-627",
        startedAt: "2026-12-13T06:00:00.000Z",
      },
      runFilePath,
    );

    try {
      const invoke = (argv: readonly string[]) =>
        runCli(argv, {
          runFilePath,
          noHeadlessFallback: true,
          io: { stdout: () => {}, stderr: () => {} },
          startHeadlessCore: async () => {
            throw new Error("should not start headless");
          },
        });

      expect(
        await invoke(["team", "rigor", "lower", "--session", "s1", "--to", "standard", "--reason", "ok", "--json"]),
      ).toBe(0);
      expect(
        await invoke([
          "team",
          "rigor",
          "lower",
          "--session",
          "s1",
          "--to",
          "standard",
          "--reason",
          "ok",
          "--cwd",
          "/explicit/repo",
          "--json",
        ]),
      ).toBe(0);
      expect(await invoke(["team", "rigor", "get", "--session", "s1", "--json"])).toBe(0);
      expect(await invoke(["team", "rigor", "check", "--session", "s1", "--json"])).toBe(0);

      expect(received[0]).toEqual({
        method: "team.rigor.lower.request",
        params: { session: "s1", to: "standard", reason: "ok", shellCwd: process.cwd() },
      });
      expect(received[1]).toEqual({
        method: "team.rigor.lower.request",
        params: { session: "s1", to: "standard", reason: "ok", cwd: "/explicit/repo" },
      });
      expect(received[2]).toEqual({
        method: "team.rigor.get",
        params: { session: "s1", shellCwd: process.cwd() },
      });
      expect(received[3]).toEqual({
        method: "team.rigor.check",
        params: { session: "s1", shellCwd: process.cwd() },
      });
    } finally {
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formats human-readable output for config.doctor (--all grouped) and config.doctor.fix", () => {
    const healthyOut = formatHumanOutput({
      ok: true,
      checkedFiles: [
        { layer: "global", path: "/tmp/home/.mira/config.yml", exists: true },
        { layer: "project", path: "/tmp/repo/.mira/config.yml", exists: false },
      ],
      issues: [],
      groups: [],
    });
    expect(healthyOut).toContain(
      "Configuration healthy (2 layers checked, 1 loaded, 0 issues).",
    );
    expect(healthyOut).toContain("✓ /tmp/home/.mira/config.yml [global]");

    const issuesOut = formatHumanOutput({
      ok: false,
      checkedFiles: [
        { layer: "global", path: "/tmp/home/.mira/config.yml", exists: true },
        { layer: "project", path: "/tmp/repo/.mira/config.yml", exists: true },
      ],
      issues: [
        {
          key: "team.flow.escalate",
          layer: "project",
          filePath: "/tmp/repo/.mira/config.yml",
          reason:
            'High-risk review escalation rules moved to "team.rigor.strict".',
          severity: "warning",
          category: "deprecated",
          fix: 'Run "mira config doctor fix" to migrate into "team.rigor.strict".',
          fixable: true,
        },
        {
          key: "team.badKey",
          layer: "project",
          filePath: "/tmp/repo/.mira/config.yml",
          reason: 'Unknown configuration key "team.badKey" (ignored)',
          severity: "warning",
          category: "unknown",
          fix: 'Remove "team.badKey" from /tmp/repo/.mira/config.yml.',
          fixable: false,
        },
      ],
      groups: [
        {
          filePath: "/tmp/repo/.mira/config.yml",
          layer: "project",
          workspacePath: "/tmp/repo",
          issues: [
            {
              key: "team.flow.escalate",
              layer: "project",
              filePath: "/tmp/repo/.mira/config.yml",
              reason:
                'High-risk review escalation rules moved to "team.rigor.strict".',
              severity: "warning",
              category: "deprecated",
              fix: 'Run "mira config doctor fix" to migrate into "team.rigor.strict".',
              fixable: true,
            },
            {
              key: "team.badKey",
              layer: "project",
              filePath: "/tmp/repo/.mira/config.yml",
              reason: 'Unknown configuration key "team.badKey" (ignored)',
              severity: "warning",
              category: "unknown",
              fix: 'Remove "team.badKey" from /tmp/repo/.mira/config.yml.',
              fixable: false,
            },
          ],
        },
      ],
    });
    expect(issuesOut).toContain(
      "Found 2 configuration issues across 1 file (2 layers checked, 2 loaded; 1 auto-fixable):",
    );
    expect(issuesOut).toContain(
      "/tmp/repo/.mira/config.yml [project] (2 issues):",
    );
    expect(issuesOut).toContain("• team.flow.escalate [deprecated]");
    expect(issuesOut).toContain(
      'Reason: High-risk review escalation rules moved to "team.rigor.strict".',
    );
    expect(issuesOut).toContain(
      'Fix:    Run "mira config doctor fix" to migrate into "team.rigor.strict".',
    );
    expect(issuesOut).toContain("• team.badKey [unknown]");

    const fixDryOut = formatHumanOutput({
      ok: false,
      dryRun: true,
      actionCount: 1,
      files: [
        {
          filePath: "/tmp/repo/.mira/config.yml",
          layer: "project",
          actions: [
            {
              key: "team.flow.escalate",
              kind: "moved",
              replacementKey: "team.rigor.strict",
              summary: 'Migrate "team.flow.escalate" into "team.rigor.strict"',
            },
          ],
        },
      ],
      changedFiles: [],
      backups: [],
      remainingIssues: [
        {
          key: "team.badKey",
          layer: "project",
          filePath: "/tmp/repo/.mira/config.yml",
          reason: 'Unknown configuration key "team.badKey" (ignored)',
          severity: "warning",
          category: "unknown",
          fix: 'Remove "team.badKey" from /tmp/repo/.mira/config.yml.',
        },
      ],
    });
    expect(fixDryOut).toContain(
      "Dry run: planned 1 migration across 1 file (no files modified):",
    );
    expect(fixDryOut).toContain(
      "✓ team.flow.escalate -> team.rigor.strict: Migrate",
    );
    expect(fixDryOut).toContain(
      "Remaining issues requiring manual attention (1):",
    );
  });
});

describe("cli-runner strict unknown-option rejection and local path resolution", () => {
  const rigorCheckCmd: CommandMetadata = {
    id: "team.rigor.check",
    domain: "team",
    action: "rigor.check",
    description: "Check merge rigor readiness",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", format: "local-path", description: "Repository path" },
        sessionId: { type: "string" },
        session: { type: "string" },
        files: { type: "string" },
        head: { type: "string" },
        labels: { type: "string" },
        patch: { type: "string" },
      },
    },
  };

  const rigorGetCmd: CommandMetadata = {
    id: "team.rigor.get",
    domain: "team",
    action: "rigor.get",
    aliases: ["rigor"],
    description: "Get rigor status",
    cwdFromShell: true,
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        session: { type: "string" },
        cwd: { type: "string", format: "local-path" },
      },
    },
  };

  it("rejects unknown --flag, --no-flag, and short -x options with valid options list", () => {
    expect(() => parseCommandArgs(rigorCheckCmd, ["--pr", "1"])).toThrow(
      /Unknown option "--pr" for "mira team rigor check"[\s\S]*Valid options:.*--cwd.*--files.*--json.*--help/,
    );
    expect(() => parseCommandArgs(rigorCheckCmd, ["--bogus", "1"])).toThrow(
      /Unknown option "--bogus"/,
    );
    expect(() => parseCommandArgs(rigorCheckCmd, ["-p", "1"])).toThrow(
      /Unknown option "-p"/,
    );
    expect(() => parseCommandArgs(rigorCheckCmd, ["--no-bogus"])).toThrow(
      /Unknown option "--no-bogus"/,
    );
    expect(() => parseCommandArgs(rigorCheckCmd, ["--no-cwd"])).toThrow(
      /not a boolean flag/,
    );
  });

  it("returns non-zero exit code from runCli for `mira team rigor check --pr 1` without dispatching RPC", async () => {
    const dispatched: string[] = [];
    const stderrLines: string[] = [];
    const code = await runCli(["team", "rigor", "check", "--pr", "1", "--json"], {
      runFilePath: join(tmpdir(), `mira-unknown-${Date.now()}-${Math.random()}.json`),
      io: {
        stdout: () => {},
        stderr: (line) => stderrLines.push(line),
      },
      startHeadlessCore: async () => ({
        async dispatch(method: string) {
          if (method === "commands.list") return [rigorCheckCmd, rigorGetCmd];
          dispatched.push(method);
          return { ok: true };
        },
        async dispose() {},
      }),
    });
    expect(code).toBe(1);
    expect(dispatched).toEqual([]);
    expect(stderrLines.join("\n")).toContain('Unknown option "--pr"');
    expect(stderrLines.join("\n")).toContain("Valid options:");
  });

  it("keeps valid dotted nested flags, kebab-case flags, --json, --help, -- separator, and negative numbers", () => {
    const nestedCmd: CommandMetadata = {
      id: "automation.create",
      domain: "automation",
      action: "create",
      description: "Create automation",
      positionalArgs: ["offset"],
      inputSchema: {
        type: "object",
        properties: {
          offset: { type: "integer" },
          dryRun: { type: "boolean" },
          scope: {
            type: "object",
            properties: {
              kind: { type: "string" },
              cwd: { type: "string", format: "local-path" },
            },
          },
          filter: {
            type: "object",
            properties: {
              status: { type: "string" },
            },
          },
        },
      },
    };

    const parsed = parseCommandArgs(
      nestedCmd,
      [
        "--no-dry-run",
        "--filter.status",
        "open",
        "--scope.kind",
        "project",
        "--scope.cwd",
        "../sibling-repo",
        "--json",
        "-1",
      ],
      { cwd: "/Users/alice/Workspace/github.com/acme/demo" },
    );
    expect(parsed.json).toBe(true);
    expect(parsed.params).toEqual({
      dryRun: false,
      filter: { status: "open" },
      scope: {
        kind: "project",
        cwd: "/Users/alice/Workspace/github.com/acme/sibling-repo",
      },
      offset: -1,
    });

    // Unknown nested key on a closed-property object must fail
    expect(() =>
      parseCommandArgs(nestedCmd, ["--filter.bogus", "1"]),
    ).toThrow(/Unknown option "--filter\.bogus"/);

    // `--help` succeeds even alongside extra flags
    const helpParsed = parseCommandArgs(rigorCheckCmd, ["--pr", "1", "--help"]);
    expect(helpParsed.help).toBe(true);

    // Tokens after `--` are treated as positional values, not options
    const afterDashCmd: CommandMetadata = {
      id: "demo.echo",
      domain: "demo",
      action: "echo",
      description: "Echo",
      positionalArgs: ["text"],
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
      },
    };
    const dashParsed = parseCommandArgs(afterDashCmd, ["--", "--not-a-flag"]);
    expect(dashParsed.params).toEqual({ text: "--not-a-flag" });
  });

  it("resolves relative and ~ local path flags against caller cwd without altering repo-relative parameters", () => {
    const baseCwd = "/Users/alice/Workspace/github.com/acme/demo";

    expect(resolveCliLocalPath("../sibling-repo", baseCwd)).toBe(
      "/Users/alice/Workspace/github.com/acme/sibling-repo",
    );
    expect(resolveCliLocalPath(".", baseCwd)).toBe(baseCwd);
    expect(resolveCliLocalPath("docs", baseCwd)).toBe(`${baseCwd}/docs`);
    expect(resolveCliLocalPath("~", baseCwd)).toBe(homedir());
    expect(resolveCliLocalPath("~/projects/mira", baseCwd)).toBe(
      resolvePath(homedir(), "projects/mira"),
    );
    expect(resolveCliLocalPath("", baseCwd)).toBe("");

    // `team.rigor.check`: --cwd resolved, --files stays repo-relative
    const checkParsed = parseCommandArgs(
      rigorCheckCmd,
      ["--cwd", "../sibling-repo", "--files", "db/migration/a.sql,src/index.ts"],
      { cwd: baseCwd },
    );
    expect(checkParsed.params).toEqual({
      cwd: "/Users/alice/Workspace/github.com/acme/sibling-repo",
      files: "db/migration/a.sql,src/index.ts",
    });

    // `workspace.readFile`: positional cwd resolved, positional path stays workspace-relative
    const readFileCmd: CommandMetadata = {
      id: "workspace.readFile",
      domain: "workspace",
      action: "readFile",
      description: "Read file",
      positionalArgs: ["cwd", "path"],
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", format: "local-path" },
          path: { type: "string", format: "repo-relative-path" },
        },
      },
    };
    expect(
      parseCommandArgs(readFileCmd, ["../sibling-repo", "src/index.ts"], { cwd: baseCwd }).params,
    ).toEqual({
      cwd: "/Users/alice/Workspace/github.com/acme/sibling-repo",
      path: "src/index.ts",
    });

    // `workspace.add`: positional path IS a local workspace directory
    const wsAddCmd: CommandMetadata = {
      id: "workspace.add",
      domain: "workspace",
      action: "add",
      description: "Add workspace",
      positionalArgs: ["path"],
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", format: "local-path" } },
      },
    };
    expect(parseCommandArgs(wsAddCmd, ["."], { cwd: baseCwd }).params).toEqual({
      path: baseCwd,
    });

    // `rules.addDir`: dir stays repo-relative, cwd resolved
    const rulesCmd: CommandMetadata = {
      id: "rules.addDir",
      domain: "rules",
      action: "addDir",
      description: "Add rules dir",
      positionalArgs: ["dir"],
      inputSchema: {
        type: "object",
        properties: {
          dir: { type: "string", format: "repo-relative-path" },
          cwd: { type: "string", format: "local-path" },
        },
      },
    };
    expect(
      parseCommandArgs(rulesCmd, [".cursor/rules", "--cwd", "../sibling-repo"], { cwd: baseCwd }).params,
    ).toEqual({
      dir: ".cursor/rules",
      cwd: "/Users/alice/Workspace/github.com/acme/sibling-repo",
    });

    // `github.preflight`: repo owner/name stays untouched, cwd resolved
    const preflightCmd: CommandMetadata = {
      id: "github.preflight",
      domain: "github",
      action: "preflight",
      description: "Preflight",
      inputSchema: {
        type: "object",
        properties: {
          repo: { type: "string", format: "non-local-path" },
          cwd: { type: "string", format: "local-path" },
        },
      },
    };
    expect(
      parseCommandArgs(preflightCmd, ["--repo", "acme/demo", "--cwd", "docs"], { cwd: baseCwd })
        .params,
    ).toEqual({
      repo: "acme/demo",
      cwd: `${baseCwd}/docs`,
    });

    // `workspace.remove`: ID stays untouched, explicit relative path resolved
    const wsRemoveCmd: CommandMetadata = {
      id: "workspace.remove",
      domain: "workspace",
      action: "remove",
      description: "Remove workspace",
      positionalArgs: ["target"],
      inputSchema: {
        type: "object",
        properties: { target: { type: "string", format: "local-path-or-id" } },
      },
    };
    expect(parseCommandArgs(wsRemoveCmd, ["ws_123"], { cwd: baseCwd }).params).toEqual({
      target: "ws_123",
    });
    expect(parseCommandArgs(wsRemoveCmd, ["../sibling-repo"], { cwd: baseCwd }).params).toEqual({
      target: "/Users/alice/Workspace/github.com/acme/sibling-repo",
    });

    // `automation.list` and `git.worktree.prune`: --project resolves as local directory path
    const autoListCmd: CommandMetadata = {
      id: "automation.list",
      domain: "automation",
      action: "list",
      description: "List automations",
      inputSchema: {
        type: "object",
        properties: { project: { type: "string", format: "local-path" } },
      },
    };
    expect(
      parseCommandArgs(autoListCmd, ["--project", "../sibling-repo"], { cwd: baseCwd }).params,
    ).toEqual({
      project: "/Users/alice/Workspace/github.com/acme/sibling-repo",
    });

    const pruneCmd: CommandMetadata = {
      id: "git.worktree.prune",
      domain: "git",
      action: "worktree.prune",
      description: "Prune worktrees",
      inputSchema: {
        type: "object",
        properties: { project: { type: "string", format: "local-path" } },
      },
    };
    expect(
      parseCommandArgs(pruneCmd, ["--project", "docs"], { cwd: baseCwd }).params,
    ).toEqual({
      project: `${baseCwd}/docs`,
    });

    // Schema-driven nested path resolution (e.g. `automation.create` `scope.cwd`)
    const nestedScopeCmd: CommandMetadata = {
      id: "automation.create",
      domain: "automation",
      action: "create",
      description: "Create automation",
      inputSchema: {
        type: "object",
        properties: {
          cwd: { type: "string", format: "local-path" },
          scope: {
            type: "object",
            properties: {
              kind: { type: "string" },
              cwd: { type: "string", format: "local-path" },
            },
          },
        },
      },
    };
    expect(
      parseCommandArgs(
        nestedScopeCmd,
        ["--cwd", "../sibling-repo", "--scope", '{"kind":"project","cwd":"./sub"}'],
        { cwd: baseCwd },
      ).params,
    ).toEqual({
      cwd: "/Users/alice/Workspace/github.com/acme/sibling-repo",
      scope: { kind: "project", cwd: `${baseCwd}/sub` },
    });
  });

  it("sends caller-resolved absolute cwd to Core when running `team rigor get --cwd ../sibling-repo`", async () => {
    const received: Array<{ method: string; params: unknown }> = [];
    const code = await runCli(["team", "rigor", "get", "--cwd", "../sibling-repo", "--json"], {
      runFilePath: join(tmpdir(), `mira-cwd-${Date.now()}-${Math.random()}.json`),
      io: { stdout: () => {}, stderr: () => {} },
      startHeadlessCore: async () => ({
        async dispatch(method: string, params?: unknown) {
          if (method === "commands.list") return [rigorGetCmd];
          received.push({ method, params });
          return { ok: true };
        },
        async dispose() {},
      }),
    });
    expect(code).toBe(0);
    expect(received).toEqual([
      {
        method: "team.rigor.get",
        params: { cwd: resolvePath(process.cwd(), "../sibling-repo") },
      },
    ]);
  });

  it("maps `mira session move <id> <dir>` to `session.move` with both sessionId and resolved cwd", async () => {
    const sessionMoveCmd: CommandMetadata = {
      id: "session.move",
      domain: "session",
      action: "move",
      description: "Move a session to another working directory",
      positionalArgs: ["sessionId", "cwd"],
      inputSchema: {
        type: "object",
        required: ["sessionId", "cwd"],
        properties: {
          sessionId: { type: "string" },
          cwd: { type: "string", format: "local-path" },
          autoContinue: { type: "boolean", default: true },
        },
      },
    };
    const received: Array<{ method: string; params: unknown }> = [];
    const runMove = (args: readonly string[]) =>
      runCli(args, {
        runFilePath: join(tmpdir(), `mira-move-${Date.now()}-${Math.random()}.json`),
        allowHeadlessSessionFallback: true,
        io: { stdout: () => {}, stderr: () => {} },
        startHeadlessCore: async () => ({
          async dispatch(method: string, params?: unknown) {
            if (method === "commands.list") return [sessionMoveCmd];
            received.push({ method, params });
            return { ok: true };
          },
          async dispose() {},
        }),
      });

    expect(await runMove(["session", "move", "sess-42", "/tmp/my folder", "--json"])).toBe(0);
    expect(await runMove(["session", "move", "sess-42", "../relative-dir", "--json"])).toBe(0);
    expect(received).toEqual([
      {
        method: "session.move",
        params: { sessionId: "sess-42", cwd: "/tmp/my folder" },
      },
      {
        method: "session.move",
        params: {
          sessionId: "sess-42",
          cwd: resolvePath(process.cwd(), "../relative-dir"),
        },
      },
    ]);
  });

  it("formats help cleanly without legacy --tier text when commands omit tier", () => {
    const teamCmds: CommandMetadata[] = [
      {
        id: "team.mode",
        domain: "team",
        action: "mode",
        description:
          "Inspect or toggle team mode (`on|off|status`); use `team rigor` for merge rigor",
        positionalArgs: ["action"],
        inputSchema: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["on", "off", "status"] },
            lock: { type: "boolean" },
            sessionId: { type: "string" },
            cwd: { type: "string" },
          },
        },
      },
    ];
    const domainHelp = formatDomainHelp("team", teamCmds);
    const cmdHelp = formatCommandHelp(teamCmds[0]!);
    expect(domainHelp.toLowerCase()).not.toContain("tier");
    expect(domainHelp).not.toContain("light|full");
    expect(cmdHelp.toLowerCase()).not.toContain("tier");
    expect(cmdHelp).not.toContain("light|full");
  });
});
