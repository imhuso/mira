import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RuntimeEvent, RuntimeModelProvider } from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  autoDecideForDimAutoMode,
  buildDimModelBinding,
  createDimRuntime,
  DIM_CAPABILITIES,
  DIM_LOCKED_VERSION,
  DIM_MANAGED_PLATFORMS,
  DIM_REQUIRED_FEATURES,
  isDimVersionCompatible,
  mapDimPermissionPreset,
  parseDimVersion,
  resolveDimActionToolClass,
  sanitizeDimMaxOutputTokens,
} from "../src/index.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@mira/runtime-dim (native App Server)", () => {
  it("parses and compares Dim semver versions against minimum threshold", () => {
    expect(parseDimVersion("dimcode 0.0.1-alpha.29")?.raw).toBe("0.0.1-alpha.29");
    expect(isDimVersionCompatible("0.0.0-alpha.28")).toBe(false);
    expect(isDimVersionCompatible("0.0.0-alpha.29")).toBe(true);
    expect(isDimVersionCompatible("0.0.1-alpha.29")).toBe(true);
    expect(isDimVersionCompatible("0.1.0")).toBe(true);
    expect(isDimVersionCompatible("invalid")).toBe(false);
  });

  it("declares managed source, installSpec, version states, and switches to external on setCustomPath", async () => {
    const missing = createDimRuntime({
      runCommand: async () => ({ ok: false, stdout: "", stderr: "", code: "ENOENT" }),
    });
    const missingDesc = await missing.describe();
    expect(missingDesc.source).toBe("managed");
    expect(missingDesc.state).toBe("not-installed");
    expect(missingDesc.requiredVersion).toBe(DIM_LOCKED_VERSION);
    expect(missingDesc.unavailableReason).toMatch(/not installed/i);

    const spec = missing.installSpec();
    expect(spec.version).toBe(DIM_LOCKED_VERSION);
    expect(spec.platforms["darwin-arm64"]?.url).toContain("dimcode-darwin-arm64");
    expect(spec.platforms["darwin-arm64"]?.integrity).toMatch(/^sha512-/);
    expect(Object.keys(DIM_MANAGED_PLATFORMS)).toEqual(
      expect.arrayContaining([
        "darwin-arm64",
        "darwin-x64",
        "linux-x64",
        "linux-arm64",
        "win32-x64",
        "win32-arm64",
      ]),
    );

    const incompatible = createDimRuntime({
      minVersion: "0.1.0-alpha.29",
      lockedVersion: "0.1.0-alpha.31",
      runCommand: async () => ({ ok: true, stdout: "dimcode 0.1.0-alpha.12\n", stderr: "" }),
    });
    const incompDesc = await incompatible.describe();
    expect(incompDesc.source).toBe("managed");
    expect(incompDesc.state).toBe("incompatible");
    expect(incompDesc.version).toBe("0.1.0-alpha.12");

    const outdated = createDimRuntime({
      minVersion: "0.1.0-alpha.29",
      lockedVersion: "0.1.0-alpha.31",
      runCommand: async () => ({ ok: true, stdout: "dimcode 0.1.0-alpha.30\n", stderr: "" }),
    });
    const outdatedDesc = await outdated.describe();
    expect(outdatedDesc.source).toBe("managed");
    expect(outdatedDesc.state).toBe("outdated");
    expect(outdatedDesc.requiredVersion).toBe("0.1.0-alpha.31");

    const probedCommands: string[] = [];
    const ready = createDimRuntime({
      minVersion: "0.1.0-alpha.29",
      lockedVersion: "0.1.0-alpha.31",
      runCommand: async (cmd) => {
        probedCommands.push(cmd);
        return { ok: true, stdout: "dimcode 0.1.0-alpha.31\n", stderr: "" };
      },
    });
    const readyDesc = await ready.describe();
    expect(readyDesc.source).toBe("managed");
    expect(readyDesc.state).toBe("ready");
    expect(probedCommands[0]).toContain(path.join("dim", "bin"));

    await ready.setCustomPath("/custom/path/to/dimcode");
    const extDesc = await ready.describe();
    expect(extDesc.source).toBe("external");
    expect(extDesc.state).toBe("ready");
    expect(probedCommands.at(-1)).toBe("/custom/path/to/dimcode");

    await ready.setCustomPath(undefined);
    expect((await ready.describe()).source).toBe("managed");
  });

  it("builds 0600 --model-config JSON without plaintext API keys and cleans up on dispose", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dim-mc-"));
    tempDirs.push(dir);

    const providers: RuntimeModelProvider[] = [
      {
        id: "openai",
        label: "OpenAI",
        api: "openai-completions",
        baseUrl: "https://api.openai.com/v1",
        apiKey: async () => "sk-secret-openai-123",
        models: [{ id: "gpt-4o", name: "GPT-4o", provider: "openai" }],
      },
      {
        id: "anthropic",
        label: "Anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        apiKey: async () => "sk-ant-secret-456",
        models: [
          { id: "claude-sonnet", name: "Claude Sonnet", provider: "anthropic" },
          { id: "claude-opus", name: "Claude Opus", provider: "anthropic" },
        ],
      },
    ];

    const binding = await buildDimModelBinding(dir, providers, {
      provider: "anthropic",
      id: "claude-opus",
    });

    expect(binding.configPath).toBeDefined();
    expect(fs.existsSync(binding.configPath!)).toBe(true);

    const raw = fs.readFileSync(binding.configPath!, "utf8");
    expect(raw).not.toContain("sk-secret-openai-123");
    expect(raw).not.toContain("sk-ant-secret-456");

    const parsed = JSON.parse(raw) as {
      defaultModel: { providerId: string; modelId: string };
      providers: Array<{ id: string; kind: string; apiKeyEnv?: string }>;
    };
    expect(parsed.defaultModel).toEqual({
      providerId: "anthropic",
      modelId: "claude-opus",
    });
    expect(parsed.providers[0]?.apiKeyEnv).toBe("MIRA_DIM_KEY_ANTHROPIC");
    expect(binding.env.MIRA_DIM_KEY_ANTHROPIC).toBe("sk-ant-secret-456");
    expect(binding.env.MIRA_DIM_KEY_OPENAI).toBe("sk-secret-openai-123");

    binding.cleanup();
    expect(fs.existsSync(binding.configPath!)).toBe(false);
  });

  it("maps Mira 4 permission modes to Dim 3 presets and records valid protocol baseline", () => {
    expect(mapDimPermissionPreset("review")).toBe("read-only");
    expect(mapDimPermissionPreset("default")).toBe("workspace-write");
    expect(mapDimPermissionPreset("auto")).toBe("workspace-write");
    expect(mapDimPermissionPreset("turbo")).toBe("full-access");
    expect(autoDecideForDimAutoMode("read_file", {}, "/tmp")).toEqual({
      kind: "allow",
      scope: "once",
    });
    expect(DIM_CAPABILITIES.rewind).toBe("fork");
    expect(DIM_CAPABILITIES.steer).toBe(true);
    expect(DIM_CAPABILITIES.addToTurn).toBe(true);
    expect(DIM_CAPABILITIES.addToTurnAttachments).toBe(false);

    const baselinePath = path.join(
      import.meta.dirname,
      "../fixtures/protocol-baseline.json",
    );
    expect(fs.existsSync(baselinePath)).toBe(true);
    const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8")) as {
      recordedVersion: string;
      protocolVersion: number;
      calls: { hello: { features: string[] } };
    };
    expect(baseline.recordedVersion).toBe(DIM_LOCKED_VERSION);
    expect(baseline.protocolVersion).toBe(4);
    for (const req of DIM_REQUIRED_FEATURES) {
      expect(baseline.calls.hello.features).toContain(req);
    }
  });

  it("connects over Unix socket, handles hello/features, streaming, steer, approval, model update, fork, and reconnect", async () => {
    // macOS Unix socket paths are limited to 104 bytes; use /tmp if os.tmpdir() is deep.
    const baseTmp = os.tmpdir().length > 40 ? "/tmp" : os.tmpdir();
    const dir = fs.mkdtempSync(path.join(baseTmp, "mira-dim-sock-"));
    tempDirs.push(dir);
    const homeDir = path.join(dir, "home");
    const sockPath = path.join(dir, "test.sock");
    const fakeServer = path.join(dir, "fake-dim-server.cjs");

    fs.writeFileSync(
      fakeServer,
      `
const net = require("node:net");
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  console.log("dimcode 0.1.0-alpha.31");
  process.exit(0);
}
const unixIdx = process.argv.indexOf("--unix");
const sockPath = process.argv[unixIdx + 1];
try { fs.rmSync(sockPath, { force: true }); } catch {}

let seq = 10;
let permVer = 0;
let permPolicy = { preset: "workspace-write", allowedTools: [], disallowedTools: [] };
let attachCount = 0;

const server = net.createServer((socket) => {
  let buf = "";
  const send = (obj) => socket.write(JSON.stringify(obj) + "\\n");
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    while (true) {
      const nl = buf.indexOf("\\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const { id, method, params } = msg;
      if (method === "hello") {
        send({ jsonrpc: "2.0", id, result: {
          protocolVersion: 4,
          serverVersion: "0.1.0-alpha.31",
          features: [
            "session.create","session.submit","session.stop","session.history",
            "session.model.update","session.permission.get","session.permission.update",
            "session.fork","session.mcp"
          ],
        }});
      } else if (method === "session.create") {
        send({ jsonrpc: "2.0", id, result: { sessionId: "s-1", sequence: seq, model: { providerId: "demo", modelId: "m1" } } });
      } else if (method === "session.attach") {
        attachCount += 1;
        send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, cwd: "${dir}", sequence: seq, defaultBranch: { branchId: "main", sequence: seq } } });
      } else if (method === "session.history") {
        send({ jsonrpc: "2.0", id, result: { events: [], through: seq, nextAfter: seq, done: true } });
      } else if (method === "session.permission.get") {
        send({ jsonrpc: "2.0", id, result: { version: permVer, policy: permPolicy } });
      } else if (method === "session.permission.update") {
        permVer += 1;
        permPolicy = params.policy;
        send({ jsonrpc: "2.0", id, result: { version: permVer, policy: permPolicy } });
      } else if (method === "session.model.update") {
        send({ jsonrpc: "2.0", id, result: { model: { providerId: params.providerId, modelId: params.modelId }, outcome: "applied" } });
      } else if (method === "session.submit") {
        seq += 1;
        send({ jsonrpc: "2.0", id, result: { event: { id: "e-" + seq, sequence: seq, type: "input", name: "message" } } });
        if (params.mode === "steer") return;
        const reqId = "req-" + seq;
        send({ jsonrpc: "2.0", method: "session.model.progress", params: { sessionId: params.sessionId, branchId: "main", requestId: reqId, text: "Hello ", textOffset: 0, thinking: "", thinkingOffset: 0 } });
        send({ jsonrpc: "2.0", method: "session.model.progress", params: { sessionId: params.sessionId, branchId: "main", requestId: reqId, text: "Hello world", textOffset: 0, thinking: "", thinkingOffset: 0 } });
        seq += 1;
        send({ jsonrpc: "2.0", method: "session.event", params: { sessionId: params.sessionId, branchId: "main", event: { sequence: seq, type: "model", name: "usage", data: { usage: { promptTokens: 10, completionTokens: 5 } } } } });
        seq += 1;
        send({ jsonrpc: "2.0", method: "session.event", params: { sessionId: params.sessionId, branchId: "main", event: { sequence: seq, type: "turn", name: "end", data: { status: "completed", reason: "end_turn" } } } });
      } else if (method === "session.fork") {
        seq += 1;
        send({ jsonrpc: "2.0", id, result: { sessionId: "s-forked-2", sequence: seq } });
      } else if (method === "session.detach" || method === "session.stop" || method === "daemon.shutdown") {
        send({ jsonrpc: "2.0", id, result: {} });
        if (method === "daemon.shutdown") {
          server.close(() => process.exit(0));
        }
      }
    }
  });
});
server.listen(sockPath, () => {
  console.log(JSON.stringify({ unixPath: sockPath }));
});
`,
    );

    const dim = createDimRuntime({
      command: process.execPath,
      commandArgs: [fakeServer],
      homeDir,
      socketPath: sockPath,
    });
    dim.registerModelProvider({
      id: "demo",
      label: "Demo",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      apiKey: async () => "sk-demo",
      models: [{ id: "m1", name: "M1", provider: "demo" }],
    });

    const session = await dim.createSession({
      cwd: dir,
      model: { provider: "demo", id: "m1" },
      systemPrompt: "Be helpful",
    });

    const events: RuntimeEvent[] = [];
    for await (const ev of session.prompt({ text: "hi" })) {
      events.push(ev);
    }
    expect(
      events
        .filter((e) => e.type === "text.delta")
        .map((e) => e.text)
        .join(""),
    ).toBe("Hello world");
    expect(events.some((e) => e.type === "usage")).toBe(true);
    expect(events.at(-1)).toEqual({ type: "turn.end", reason: "done" });

    // Switch model & permission mode
    await session.setModel({ provider: "demo", id: "m1" });
    await session.setPermissionMode?.("review");

    // Fork rewind
    const rewound = await session.rewindToTurn?.(1);
    expect(rewound?.forkedRef?.sessionId).toBe("s-forked-2");

    // Simulate socket disconnect -> auto-reconnect & re-attach
    const reconnected = new Promise<void>((resolve) => {
      const unsub = dim.client.onReconnected(() => {
        unsub();
        resolve();
      });
    });
    dim.client.forceDisconnectSocket();
    await reconnected;
    expect(dim.client.isConnected).toBe(true);

    await session.dispose();
    await dim.dispose();
  });

  it("denies pending approvals and settles active turn on abort even if Dim emits no turn.end, and honors evaluateToolPermission + session scope", async () => {
    const baseTmp = os.tmpdir().length > 40 ? "/tmp" : os.tmpdir();
    const dir = fs.mkdtempSync(path.join(baseTmp, "mira-dim-abort-"));
    const extraRoot = fs.mkdtempSync(path.join(baseTmp, "mira-dim-extra-"));
    tempDirs.push(dir, extraRoot);
    const homeDir = path.join(dir, "home");
    const sockPath = path.join(dir, "test.sock");
    const fakeServer = path.join(dir, "fake-dim-abort-server.cjs");
    const logPath = path.join(dir, "rpc-log.jsonl");

    // Unit-check tool classification & autoDecide helpers
    expect(
      resolveDimActionToolClass(
        "mcp_mira_tools_bash_abc123",
        {},
        new Map([
          [
            "bash",
            {
              name: "bash",
              description: "run",
              inputSchema: {},
              toolClass: "exec",
              execute: async () => ({ content: [{ type: "text" as const, text: "" }] }),
            },
          ],
        ]),
      ),
    ).toBe("exec");
    expect(resolveDimActionToolClass("web_fetch", {})).toBe("network");
    expect(resolveDimActionToolClass("subagent", {})).toBe("spawn");
    expect(autoDecideForDimAutoMode("web_fetch", {}, dir)).toEqual({
      kind: "allow",
      scope: "once",
    });
    expect(autoDecideForDimAutoMode("subagent", {}, dir)).toEqual({
      kind: "allow",
      scope: "once",
    });
    expect(
      autoDecideForDimAutoMode(
        "write_file",
        { filePath: path.join(extraRoot, "ok.txt") },
        dir,
        [extraRoot],
      ),
    ).toEqual({ kind: "allow", scope: "once" });
    expect(
      autoDecideForDimAutoMode("write_file", { path: ".env.local" }, dir),
    ).toBeUndefined();
    expect(
      autoDecideForDimAutoMode(
        "mcp_mira_tools_bash_xyz",
        { command: "ls -la" },
        dir,
      ),
    ).toBeUndefined();

    fs.writeFileSync(
      fakeServer,
      `
const net = require("node:net");
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  console.log("dimcode 0.1.0-alpha.31");
  process.exit(0);
}
const unixIdx = process.argv.indexOf("--unix");
const sockPath = process.argv[unixIdx + 1];
const logPath = ${JSON.stringify(logPath)};
try { fs.rmSync(sockPath, { force: true }); } catch {}

let seq = 10;
const record = (entry) => fs.appendFileSync(logPath, JSON.stringify(entry) + "\\n");

const server = net.createServer((socket) => {
  let buf = "";
  const send = (obj) => socket.write(JSON.stringify(obj) + "\\n");
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    while (true) {
      const nl = buf.indexOf("\\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const { id, method, params } = msg;
      record({ method, params });
      if (method === "hello") {
        send({ jsonrpc: "2.0", id, result: {
          protocolVersion: 4,
          serverVersion: "0.1.0-alpha.31",
          features: [
            "session.create","session.submit","session.stop","session.history",
            "session.model.update","session.permission.get","session.permission.update",
            "session.fork","session.mcp"
          ],
        }});
      } else if (method === "session.create") {
        send({ jsonrpc: "2.0", id, result: { sessionId: "s-abort", sequence: seq, model: { providerId: "demo", modelId: "m1" } } });
      } else if (method === "session.attach") {
        send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, cwd: ${JSON.stringify(dir)}, sequence: seq, defaultBranch: { branchId: "main", sequence: seq } } });
      } else if (method === "session.submit") {
        seq += 1;
        send({ jsonrpc: "2.0", id, result: { event: { id: "e-" + seq, sequence: seq, type: "input", name: "message" } } });
        if (params.text === "trigger-abort-on-approval") {
          send({ jsonrpc: "2.0", method: "approval.request", params: {
            sessionId: params.sessionId,
            requestId: "req-bash-1",
            call: { name: "mcp_mira_tools_bash_hash", input: { command: "ls -la" } },
            reason: "unclassified tool",
          }});
          // Intentionally emit NO turn.end even after session.stop!
        } else if (params.text === "trigger-session-scope") {
          // 1. Network tool should be auto-allowed by evaluateToolPermission
          send({ jsonrpc: "2.0", method: "approval.request", params: {
            sessionId: params.sessionId,
            requestId: "req-net-1",
            call: { name: "web_fetch", input: { url: "https://example.com" } },
          }});
          // 2. Bash tool requires approval
          send({ jsonrpc: "2.0", method: "approval.request", params: {
            sessionId: params.sessionId,
            requestId: "req-bash-2",
            call: { name: "mcp_mira_tools_bash_hash", input: { command: "echo hi" } },
          }});
        }
      } else if (method === "approval.respond") {
        send({ jsonrpc: "2.0", id, result: {} });
        if (params.requestId === "req-bash-2" && params.decision === "allow") {
          // Emit a second bash approval request; should be auto-allowed by session scope!
          send({ jsonrpc: "2.0", method: "approval.request", params: {
            sessionId: params.sessionId,
            requestId: "req-bash-3",
            call: { name: "mcp_mira_tools_bash_hash", input: { command: "echo again" } },
          }});
        } else if (params.requestId === "req-bash-3" && params.decision === "allow") {
          seq += 1;
          send({ jsonrpc: "2.0", method: "session.event", params: {
            sessionId: params.sessionId,
            branchId: "main",
            event: { sequence: seq, type: "turn", name: "end", data: { status: "completed", reason: "end_turn" } },
          }});
        }
      } else if (method === "session.detach" || method === "session.stop" || method === "daemon.shutdown") {
        send({ jsonrpc: "2.0", id, result: {} });
        if (method === "daemon.shutdown") {
          server.close(() => process.exit(0));
        }
      }
    }
  });
});
server.listen(sockPath, () => {
  console.log(JSON.stringify({ unixPath: sockPath }));
});
`,
    );

    const dim = createDimRuntime({
      command: process.execPath,
      commandArgs: [fakeServer],
      homeDir,
      socketPath: sockPath,
    });
    dim.registerModelProvider({
      id: "demo",
      label: "Demo",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      apiKey: async () => "sk-demo",
      models: [{ id: "m1", name: "M1", provider: "demo" }],
    });

    const session = await dim.createSession({
      cwd: dir,
      model: { provider: "demo", id: "m1" },
      permissionMode: "auto",
      evaluateToolPermission: (req) => !req.toolAllowlisted && req.toolClass !== "network",
    });

    // Turn 1: abort while waiting for approval; must deny pending approval & settle turn immediately
    const turn1Events: RuntimeEvent[] = [];
    for await (const ev of session.prompt({ text: "trigger-abort-on-approval" })) {
      turn1Events.push(ev);
      if (ev.type === "approval.request") {
        await session.abort();
      }
    }
    expect(
      turn1Events.some(
        (e) => e.type === "approval.request" && e.id === "req-bash-1",
      ),
    ).toBe(true);
    expect(turn1Events.at(-1)).toEqual({ type: "turn.end", reason: "aborted" });

    // Turn 2: web_fetch auto-allowed by evaluateToolPermission; bash approved with scope "session" auto-allows next bash
    const turn2Events: RuntimeEvent[] = [];
    for await (const ev of session.prompt({ text: "trigger-session-scope" })) {
      turn2Events.push(ev);
      if (ev.type === "approval.request") {
        await session.respond(ev.id, { kind: "allow", scope: "session" });
      }
    }
    const turn2Approvals = turn2Events.filter(
      (e) => e.type === "approval.request",
    );
    expect(turn2Approvals).toHaveLength(1);
    expect(turn2Approvals[0]?.id).toBe("req-bash-2");
    expect(turn2Events.at(-1)).toEqual({ type: "turn.end", reason: "done" });

    const rpcLog = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map(
        (l) => JSON.parse(l) as { method: string; params: Record<string, unknown> },
      );
    const responses = rpcLog.filter((e) => e.method === "approval.respond");
    expect(responses).toContainEqual({
      method: "approval.respond",
      params: expect.objectContaining({
        requestId: "req-bash-1",
        decision: "deny",
      }),
    });
    expect(responses).toContainEqual({
      method: "approval.respond",
      params: expect.objectContaining({
        requestId: "req-net-1",
        decision: "allow",
      }),
    });
    expect(responses).toContainEqual({
      method: "approval.respond",
      params: expect.objectContaining({
        requestId: "req-bash-3",
        decision: "allow",
      }),
    });

    await session.dispose();
    await dim.dispose();
  });

  it("rejects resumeSession when attached backend cwd differs from requested cwd so Core falls back instead of running in old dir", async () => {
    const baseTmp = os.tmpdir().length > 40 ? "/tmp" : os.tmpdir();
    const dir = fs.mkdtempSync(path.join(baseTmp, "mira-dim-cwd-"));
    tempDirs.push(dir);
    const dirA = path.join(dir, "a");
    const dirB = path.join(dir, "b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const homeDir = path.join(dir, "home");
    const sockPath = path.join(dir, "test.sock");
    const fakeServer = path.join(dir, "fake-dim-cwd.cjs");
    const detachLog = path.join(dir, "detached.json");

    fs.writeFileSync(
      fakeServer,
      `
const net = require("node:net");
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  console.log("dimcode 0.1.0-alpha.31");
  process.exit(0);
}
const unixIdx = process.argv.indexOf("--unix");
const sockPath = process.argv[unixIdx + 1];
try { fs.rmSync(sockPath, { force: true }); } catch {}
const detached = [];
const server = net.createServer((socket) => {
  let buf = "";
  const send = (obj) => socket.write(JSON.stringify(obj) + "\\n");
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    while (true) {
      const nl = buf.indexOf("\\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const { id, method, params } = JSON.parse(line);
      if (method === "hello") {
        send({ jsonrpc: "2.0", id, result: {
          protocolVersion: 4,
          serverVersion: "0.1.0-alpha.31",
          features: [
            "session.create","session.submit","session.stop","session.history",
            "session.model.update","session.permission.get","session.permission.update",
            "session.fork","session.mcp"
          ],
        }});
      } else if (method === "session.attach") {
        send({ jsonrpc: "2.0", id, result: {
          sessionId: params.sessionId,
          cwd: ${JSON.stringify(dirA)},
          sequence: 5,
          defaultBranch: { branchId: "main", sequence: 5 },
        }});
      } else if (method === "session.detach") {
        detached.push(params.sessionId);
        fs.writeFileSync(${JSON.stringify(detachLog)}, JSON.stringify(detached));
        send({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "daemon.shutdown") {
        send({ jsonrpc: "2.0", id, result: {} });
        server.close(() => process.exit(0));
      } else {
        send({ jsonrpc: "2.0", id, result: {} });
      }
    }
  });
});
server.listen(sockPath, () => {
  console.log(JSON.stringify({ unixPath: sockPath }));
});
`,
    );

    const dim = createDimRuntime({
      command: process.execPath,
      commandArgs: [fakeServer],
      homeDir,
      socketPath: sockPath,
    });
    dim.registerModelProvider({
      id: "demo",
      label: "Demo",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      apiKey: async () => "sk-demo",
      models: [{ id: "m1", name: "M1", provider: "demo" }],
    });

    // Same cwd succeeds
    const same = await dim.resumeSession(
      { runtimeId: "dim", sessionId: "s-dim-1", cwd: dirA },
      { cwd: dirA },
    );
    expect(same.ref.sessionId).toBe("s-dim-1");
    await same.dispose();

    // Different cwd rejects AND detaches the session on the backend
    await expect(
      dim.resumeSession(
        { runtimeId: "dim", sessionId: "s-dim-1", cwd: dirB },
        { cwd: dirB },
      ),
    ).rejects.toThrow(/cannot resume in/i);

    const detached = JSON.parse(fs.readFileSync(detachLog, "utf8")) as string[];
    expect(detached.filter((id) => id === "s-dim-1").length).toBeGreaterThanOrEqual(2);

    await dim.dispose();
  });
});

describe("@mira/runtime-dim declared output budget clamping", () => {
  it("clamps inflated maxOutputTokens and preserves legitimate declarations", () => {
    expect(sanitizeDimMaxOutputTokens(undefined, 200_000)).toBeUndefined();
    expect(sanitizeDimMaxOutputTokens(0, 200_000)).toBeUndefined();
    expect(sanitizeDimMaxOutputTokens(Number.NaN, 200_000)).toBeUndefined();
    // routing-group aggregate windows declared as single-turn output
    expect(sanitizeDimMaxOutputTokens(1_000_000, 1_000_000)).toBe(65_536);
    expect(sanitizeDimMaxOutputTokens(4_194_304, 4_194_304)).toBe(65_536);
    expect(sanitizeDimMaxOutputTokens(262_000, 262_000)).toBe(65_536);
    expect(sanitizeDimMaxOutputTokens(384_000, 1_000_000)).toBe(65_536);
    // legitimately small declarations survive untouched
    expect(sanitizeDimMaxOutputTokens(32_768, 32_768)).toBe(32_768);
    expect(sanitizeDimMaxOutputTokens(8_192, 8_192)).toBe(8_192);
    expect(sanitizeDimMaxOutputTokens(16_000, 200_000)).toBe(16_000);
    expect(sanitizeDimMaxOutputTokens(128_000, 200_000)).toBe(128_000);
  });

  it("writes the clamped budget into the generated model config", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dim-cap-"));
    tempDirs.push(dir);
    const providers: RuntimeModelProvider[] = [
      {
        id: "magpie",
        label: "Magpie",
        api: "openai-completions",
        baseUrl: "https://example.invalid/v1",
        apiKey: async () => "sk-test",
        models: [
          {
            id: "group/team-coder-high",
            name: "team-coder-high",
            provider: "magpie",
            contextWindow: 1_000_000,
            maxOutputTokens: 1_000_000,
          },
        ],
      },
    ];
    const binding = await buildDimModelBinding(dir, providers);
    const parsed = JSON.parse(fs.readFileSync(binding.configPath!, "utf8")) as {
      providers: Array<{
        models: Array<{ id: string; contextWindow: number; maxOutputTokens: number; config: { maxTokens: number } }>;
      }>;
    };
    const entry = parsed.providers[0]?.models[0];
    expect(entry?.id).toBe("group/team-coder-high");
    expect(entry?.contextWindow).toBe(1_000_000);
    expect(entry?.maxOutputTokens).toBe(65_536);
    expect(entry?.config.maxTokens).toBe(65_536);
    binding.cleanup();
  });
});

describe("@mira/runtime-dim addToTurn", () => {
  it("submits mid-turn with mode: steer without stopping, rejects attachments, and returns not_running when idle", async () => {
    // macOS Unix socket paths are limited to 104 bytes; use /tmp if os.tmpdir() is deep.
    const baseTmp = os.tmpdir().length > 40 ? "/tmp" : os.tmpdir();
    const dir = fs.mkdtempSync(path.join(baseTmp, "mira-dim-add-"));
    tempDirs.push(dir);
    const homeDir = path.join(dir, "home");
    const sockPath = path.join(dir, "dim.sock");
    const logPath = path.join(dir, "rpc.json");
    const fakeServer = path.join(dir, "fake-dim-add.mjs");
    fs.writeFileSync(
      fakeServer,
      `
import fs from "node:fs";
import net from "node:net";
if (process.argv.includes("--version")) {
  console.log("dimcode 0.1.0-alpha.31");
  process.exit(0);
}
const sockPath = process.argv[process.argv.indexOf("--unix") + 1];
const logPath = ${JSON.stringify(logPath)};
const recorded = [];
let seq = 1;
const flush = () => fs.writeFileSync(logPath, JSON.stringify(recorded));
const server = net.createServer((socket) => {
  let buf = "";
  const send = (obj) => socket.write(JSON.stringify(obj) + "\\n");
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const { id, method, params = {} } = msg;
      recorded.push({ method, params });
      flush();
      if (method === "hello") {
        send({ jsonrpc: "2.0", id, result: { protocolVersion: 4, serverVersion: "0.1.0-alpha.31", features: ["session.create","session.submit","session.stop","session.history","session.model.update","session.permission.get","session.permission.update"] } });
      } else if (method === "session.create") {
        send({ jsonrpc: "2.0", id, result: { sessionId: "s-add", sequence: seq, model: { providerId: "demo", modelId: "m1" } } });
      } else if (method === "session.attach") {
        send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, cwd: ${JSON.stringify(dir)}, sequence: seq, defaultBranch: { branchId: "main", sequence: seq } } });
      } else if (method === "session.history") {
        send({ jsonrpc: "2.0", id, result: { events: [], through: seq, nextAfter: seq, done: true } });
      } else if (method === "session.permission.get") {
        send({ jsonrpc: "2.0", id, result: { version: 1, policy: { preset: "workspace-write", allowedTools: [], disallowedTools: [] } } });
      } else if (method === "session.permission.update") {
        send({ jsonrpc: "2.0", id, result: { version: 2, policy: params.policy } });
      } else if (method === "session.submit") {
        if (params.text === "fail-me") {
          send({ jsonrpc: "2.0", id, error: { code: -32000, message: "submit failed" } });
          return;
        }
        seq += 1;
        send({ jsonrpc: "2.0", id, result: { event: { id: "e-" + seq, sequence: seq, type: "input", name: "message" } } });
        if (params.mode === "steer" && params.text === "finish-now") {
          seq += 1;
          send({ jsonrpc: "2.0", method: "session.event", params: { sessionId: params.sessionId, branchId: "main", event: { sequence: seq, type: "turn", name: "end", data: { status: "completed" } } } });
        }
      } else if (method === "session.detach" || method === "session.stop" || method === "daemon.shutdown") {
        send({ jsonrpc: "2.0", id, result: {} });
        if (method === "daemon.shutdown") server.close(() => process.exit(0));
      }
    }
  });
});
server.listen(sockPath, () => console.log(JSON.stringify({ unixPath: sockPath })));
`,
    );

    const dim = createDimRuntime({
      command: process.execPath,
      commandArgs: [fakeServer],
      homeDir,
      socketPath: sockPath,
    });
    dim.registerModelProvider({
      id: "demo",
      label: "Demo",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      apiKey: async () => "sk-demo",
      models: [{ id: "m1", name: "M1", provider: "demo" }],
    });

    try {
      const session = await dim.createSession({
        cwd: dir,
        model: { provider: "demo", id: "m1" },
      });

      // Idle session does not call session.submit.
      expect(await session.addToTurn?.({ text: "idle-note" })).toEqual({
        status: "not_running",
      });

      const drain = (async () => {
        for await (const _ev of session.prompt({ text: "long-turn" })) {
          // drain
        }
      })();
      await new Promise((r) => setTimeout(r, 80));

      // Attachments are rejected loudly instead of dropped.
      await expect(
        session.addToTurn?.({
          text: "with file",
          attachments: [{ type: "image", name: "a.png", path: "/tmp/a.png" }],
        }),
      ).rejects.toThrow(/attachments/i);

      // Failed submit rejects without calling session.stop.
      await expect(
        session.addToTurn?.({ text: "fail-me" }, { messageId: "m-fail" }),
      ).rejects.toThrow("submit failed");

      // Valid mid-turn addition sends mode: "steer" and reports emitsConsumedEvent: false.
      const res = await session.addToTurn?.(
        { text: "finish-now" },
        { messageId: "m-dim-1" },
      );
      expect(res).toEqual({
        status: "queued",
        messageId: "m-dim-1",
        emitsConsumedEvent: false,
      });

      await drain;

      const recorded = JSON.parse(fs.readFileSync(logPath, "utf8")) as Array<{
        method: string;
        params: Record<string, unknown>;
      }>;
      expect(recorded.some((r) => r.method === "session.stop")).toBe(false);
      expect(
        recorded.some(
          (r) =>
            r.method === "session.submit" &&
            r.params.mode === "steer" &&
            r.params.text === "finish-now",
        ),
      ).toBe(true);
    } finally {
      await dim.dispose();
    }
  });

  it("denies out-of-worktree read-only approval requests on untrustedOrigin sessions without prompting owner", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dim-ut-"));
    const wtDir = path.join(tmpRoot, "wt");
    const outDir = path.join(tmpRoot, "out");
    const homeDir = path.join(tmpRoot, "home");
    const sockPath = path.join(tmpRoot, "dim.sock");
    const fakeServer = path.join(tmpRoot, "fake-dim.mjs");
    fs.mkdirSync(wtDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const insideFile = path.join(wtDir, "ok.ts");
    const outsideFile = path.join(outDir, "secret.ts");
    const symFile = path.join(wtDir, "escape.ts");
    const sshKeyFile = path.join(wtDir, ".ssh", "id_rsa");
    fs.mkdirSync(path.dirname(sshKeyFile), { recursive: true });
    fs.writeFileSync(insideFile, "export const ok = 1;\n", "utf8");
    fs.writeFileSync(outsideFile, "export const secret = 1;\n", "utf8");
    fs.writeFileSync(sshKeyFile, "private-key\n", "utf8");
    fs.symlinkSync(outsideFile, symFile);
    const logPath = path.join(tmpRoot, "responses.json");
    fs.writeFileSync(
      fakeServer,
      `
import fs from "node:fs";
import net from "node:net";
if (process.argv.includes("--version")) {
  console.log("dimcode 0.1.0-alpha.31");
  process.exit(0);
}
const sockPath = process.argv[process.argv.indexOf("--unix") + 1];
const logPath = ${JSON.stringify(logPath)};
const decisions = [];
const server = net.createServer((socket) => {
  let buf = "";
  const send = (obj) => socket.write(JSON.stringify(obj) + "\\n");
  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const { id, method, params = {} } = JSON.parse(line);
      if (method === "hello") {
        send({ jsonrpc: "2.0", id, result: { protocolVersion: 4, serverVersion: "0.1.0-alpha.31", features: ["session.create","session.submit","session.stop","session.history","session.model.update","session.permission.get","session.permission.update"] } });
      } else if (method === "session.create") {
        send({ jsonrpc: "2.0", id, result: { sessionId: "s-ut", sequence: 1, model: { providerId: "demo", modelId: "m1" } } });
      } else if (method === "session.attach") {
        send({ jsonrpc: "2.0", id, result: { sessionId: params.sessionId, cwd: ${JSON.stringify(wtDir)}, sequence: 1, defaultBranch: { branchId: "main", sequence: 1 } } });
      } else if (method === "session.history") {
        send({ jsonrpc: "2.0", id, result: { events: [], through: 1, nextAfter: 1, done: true } });
      } else if (method === "session.submit") {
        send({ jsonrpc: "2.0", id, result: { event: { id: "e1", sequence: 2, type: "input", name: "message" } } });
        send({ jsonrpc: "2.0", method: "approval.request", params: { sessionId: "s-ut", branchId: "main", requestId: "req-ok", toolName: "read_file", input: { path: ${JSON.stringify(insideFile)} } } });
        send({ jsonrpc: "2.0", method: "approval.request", params: { sessionId: "s-ut", branchId: "main", requestId: "req-abs", toolName: "read_file", input: { path: ${JSON.stringify(outsideFile)} } } });
        send({ jsonrpc: "2.0", method: "approval.request", params: { sessionId: "s-ut", branchId: "main", requestId: "req-dot", toolName: "read_file", input: { path: "../out/secret.ts" } } });
        send({ jsonrpc: "2.0", method: "approval.request", params: { sessionId: "s-ut", branchId: "main", requestId: "req-sym", toolName: "read_file", input: { path: ${JSON.stringify(symFile)} } } });
        send({ jsonrpc: "2.0", method: "approval.request", params: { sessionId: "s-ut", branchId: "main", requestId: "req-url", toolName: "read_file", input: { path: "session://other" } } });
        send({ jsonrpc: "2.0", method: "approval.request", params: { sessionId: "s-ut", branchId: "main", requestId: "req-nopath", toolName: "grep", input: { pattern: "secret" } } });
        send({ jsonrpc: "2.0", method: "approval.request", params: { sessionId: "s-ut", branchId: "main", requestId: "req-search", toolName: "grep_search", input: { searchPath: ${JSON.stringify(outDir)}, pattern: "secret" } } });
        send({ jsonrpc: "2.0", method: "approval.request", params: { sessionId: "s-ut", branchId: "main", requestId: "req-ssh", toolName: "read_file", input: { path: ${JSON.stringify(sshKeyFile)} } } });
        setTimeout(() => {
          send({ jsonrpc: "2.0", method: "session.event", params: { sessionId: "s-ut", branchId: "main", event: { sequence: 3, type: "turn", name: "end", data: { status: "completed" } } } });
        }, 60);
      } else if (method === "approval.respond") {
        decisions.push({ requestId: params.requestId, decision: params.decision });
        fs.writeFileSync(logPath, JSON.stringify(decisions));
        send({ jsonrpc: "2.0", id, result: {} });
      } else if (method === "session.detach" || method === "session.stop" || method === "daemon.shutdown") {
        send({ jsonrpc: "2.0", id, result: {} });
        if (method === "daemon.shutdown") server.close(() => process.exit(0));
      }
    }
  });
});
server.listen(sockPath, () => console.log(JSON.stringify({ unixPath: sockPath })));
`,
    );
    const dim = createDimRuntime({
      command: process.execPath,
      commandArgs: [fakeServer],
      homeDir,
      socketPath: sockPath,
    });
    dim.registerModelProvider({
      id: "demo",
      label: "Demo",
      api: "openai-completions",
      baseUrl: "https://example.invalid/v1",
      apiKey: async () => "sk-demo",
      models: [{ id: "m1", name: "M1", provider: "demo" }],
    });
    const approvalPrompts: string[] = [];
    try {
      const session = await dim.createSession({
        cwd: wtDir,
        model: { provider: "demo", id: "m1" },
        metadata: { untrustedOrigin: true },
        evaluateToolPermission: () => false,
      });
      for await (const ev of session.prompt({ text: "read files" })) {
        if (ev.type === "approval.request") approvalPrompts.push(ev.id);
      }
      expect(approvalPrompts).toEqual([]);
      const decisions = JSON.parse(fs.readFileSync(logPath, "utf8")) as Array<{
        requestId: string;
        decision: string;
      }>;
      expect(decisions).toEqual([
        { requestId: "req-ok", decision: "allow" },
        { requestId: "req-abs", decision: "deny" },
        { requestId: "req-dot", decision: "deny" },
        { requestId: "req-sym", decision: "deny" },
        { requestId: "req-url", decision: "deny" },
        { requestId: "req-nopath", decision: "deny" },
        { requestId: "req-search", decision: "deny" },
        { requestId: "req-ssh", decision: "deny" },
      ]);
    } finally {
      await dim.dispose();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
