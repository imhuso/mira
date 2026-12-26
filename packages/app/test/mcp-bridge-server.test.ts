import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel, RUNTIME_POINT } from "@mira/kernel";
import type {
  AgentRuntime,
  ModelInfo,
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeMcpServerSpec,
  RuntimeSession,
  RuntimeSessionTool,
  SessionOptions,
  SessionRef,
  UserInput,
} from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalMcpBridgeServer,
  MIRA_READ_RESOURCE_TOOL_NAME,
  MIRA_TOOLS_MCP_SERVER_NAME,
  MIRA_WRITE_RESOURCE_TOOL_NAME,
  RuntimeService,
  SessionService,
  selectToolsForExternalMcpBridge,
} from "../src/index.ts";

const bridgesToClose: LocalMcpBridgeServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (bridgesToClose.length > 0) {
    await bridgesToClose.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("LocalMcpBridgeServer", () => {
  it("enforces bearer auth and serves initialize, tools/list, and tools/call over HTTP", async () => {
    const bridge = new LocalMcpBridgeServer();
    bridgesToClose.push(bridge);

    const retained: string[] = [];
    const tools: RuntimeSessionTool[] = [
      {
        name: "retain",
        label: "Retain Memory",
        description: "Store long-term facts in memory",
        inputSchema: {
          type: "object",
          properties: { content: { type: "string" } },
          required: ["content"],
        },
        readOnlyHint: false,
        async execute(call) {
          const content = String(call.arguments.content ?? "");
          retained.push(content);
          return {
            content: [
              { type: "text", text: `Retained: ${content}` },
              { type: "json", data: { count: retained.length } },
            ],
          };
        },
      },
    ];

    const reg = await bridge.registerSession("/tmp/demo", tools);
    expect(reg.spec.name).toBe(MIRA_TOOLS_MCP_SERVER_NAME);
    expect(reg.spec.transport).toBe("http");
    expect(reg.spec.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]+$/);
    expect(reg.spec.headers?.Authorization).toMatch(/^Bearer /);

    // 1. Unauthorized request rejected
    const unauth = await fetch(reg.spec.url!, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(unauth.status).toBe(401);

    const headers = {
      "Content-Type": "application/json",
      ...reg.spec.headers,
    };

    // 2. initialize
    const initRes = await fetch(reg.spec.url!, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(initRes.status).toBe(200);
    const initJson = (await initRes.json()) as {
      result: { serverInfo: { name: string } };
    };
    expect(initJson.result.serverInfo.name).toBe(MIRA_TOOLS_MCP_SERVER_NAME);

    // 3. tools/list
    const listRes = await fetch(reg.spec.url!, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string; annotations?: { title?: string } }> };
    };
    expect(listJson.result.tools).toHaveLength(1);
    expect(listJson.result.tools[0]?.name).toBe("retain");
    expect(listJson.result.tools[0]?.annotations?.title).toBe("Retain Memory");

    // 4. tools/call
    const callRes = await fetch(reg.spec.url!, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "retain", arguments: { content: "prefers Bun" } },
      }),
    });
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    expect(retained).toEqual(["prefers Bun"]);
    expect(callJson.result.content[0]?.text).toBe("Retained: prefers Bun");
    expect(callJson.result.content[1]?.text).toBe('{"count":1}');

    // 5. Dispose removes session route
    reg.dispose();
    const afterDispose = await fetch(reg.spec.url!, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
    });
    expect(afterDispose.status).toBe(404);
  });

  it("SessionService automatically bridges SessionOptions.tools for runtimes with inProcessTools: false", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mcp-sess-"));
    tempDirs.push(dir);

    let capturedMcpServers: readonly RuntimeMcpServerSpec[] | undefined;
    const caps: RuntimeCapabilities = {
      subagents: false,
      sessionResume: true,
      thinkingStream: false,
      approvalCallback: true,
      mcp: true,
      modelSwitching: true,
      modelProviders: false,
      costTracking: false,
      rewind: "none",
      steer: false,
      listModels: false,
      modelSwitchInTurn: false,
      permissionModes: ["review", "default", "auto", "turbo"],
      inProcessTools: false,
    };

    const externalRuntime: AgentRuntime = {
      id: "ext",
      capabilities: () => caps,
      async createSession(opts: SessionOptions): Promise<RuntimeSession> {
        capturedMcpServers = opts.mcpServers;
        return {
          ref: { runtimeId: "ext", sessionId: "ext-1" },
          async *prompt(_input: UserInput): AsyncIterable<RuntimeEvent> {
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession(ref: SessionRef): Promise<RuntimeSession> {
        throw new Error(`not found: ${ref.sessionId}`);
      },
      async listModels(): Promise<readonly ModelInfo[]> {
        return [];
      },
      supportedApis: () => [],
    };

    const kernel = createKernel();
    kernel.contributions.add(RUNTIME_POINT, externalRuntime, "runtime-ext");
    new RuntimeService(kernel);
    const sessions = new SessionService(kernel);

    const tool: RuntimeSessionTool = {
      name: "recall",
      description: "Search memory",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      readOnlyHint: true,
      async execute(call) {
        return {
          content: [{ type: "text", text: `found:${String(call.arguments.query)}` }],
        };
      },
    };

    const summary = await sessions.createSession({ cwd: dir, tools: [tool] });
    const bridgeSpec = capturedMcpServers?.find(
      (s) => s.name === MIRA_TOOLS_MCP_SERVER_NAME,
    );
    expect(bridgeSpec).toBeDefined();
    expect(bridgeSpec?.transport).toBe("http");

    // Verify the bridged tool is callable over HTTP
    const callRes = await fetch(bridgeSpec!.url!, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...bridgeSpec!.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "recall", arguments: { query: "mira" } },
      }),
    });
    const json = (await callRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(json.result.content[0]?.text).toBe("found:mira");

    await sessions.disposeSession(summary.id);
    await sessions.disposeAll();
  });

  it("reuses stable sessionKey across idle release/resume and silently accepts stale notifications", async () => {
    const bridge = new LocalMcpBridgeServer();
    bridgesToClose.push(bridge);

    const makeTool = (tag: string): RuntimeSessionTool => ({
      name: "todo",
      description: "Manage todo",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        return { content: [{ type: "text", text: tag }] };
      },
    });

    const first = await bridge.registerSession("/tmp/demo", [makeTool("v1")], {
      sessionKey: "58fcbe2d1122334455667788",
    });
    expect(first.spec.url).toMatch(/\/mcp\/58fcbe2d1122334455667788$/);
    expect(first.spec.timeoutSeconds).toBe(86_400);

    // Re-registering the same sessionKey (e.g. on resume) keeps the exact same URL
    // and protects against stale handle disposal removing the active registration.
    const second = await bridge.registerSession("/tmp/demo", [makeTool("v2")], {
      sessionKey: first.sessionKey,
    });
    expect(second.spec.url).toBe(first.spec.url);
    first.dispose();

    const headers = {
      "Content-Type": "application/json",
      ...second.spec.headers,
    };
    const callRes = await fetch(second.spec.url!, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "todo", arguments: {} },
      }),
    });
    expect(callRes.status).toBe(200);
    const callJson = (await callRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(callJson.result.content[0]?.text).toBe("v2");

    // Once disposed, stale client notifications (e.g. notifications/roots/list_changed)
    // must receive 202 instead of 404 so the client does not drop the server entry.
    second.dispose();
    const staleNotif = await fetch(second.spec.url!, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/roots/list_changed",
      }),
    });
    expect(staleNotif.status).toBe(202);
  });

  it("streams SSE responses for long-running interactive tools like ask when Accept includes text/event-stream", async () => {
    const bridge = new LocalMcpBridgeServer();
    bridgesToClose.push(bridge);

    const askTool: RuntimeSessionTool = {
      name: "ask",
      description: "Ask user",
      inputSchema: { type: "object", properties: {} },
      async execute() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          content: [{ type: "text", text: '{"confirm":"yes"}' }],
        };
      },
    };

    const reg = await bridge.registerSession("/tmp/demo", [askTool]);
    const res = await fetch(reg.spec.url!, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...reg.spec.headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "ask",
          arguments: { title: "Confirm prod write" },
          _meta: { progressToken: "pt-1" },
        },
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    expect(body).toContain("event: message");
    expect(body).toContain('\\"confirm\\":\\"yes\\"');
  });

  it("documents supported URI prefixes on mira_read_resource and rejects unsupported git:// / issue://", async () => {
    const baseTools: RuntimeSessionTool[] = [
      {
        name: "read",
        description: "read",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
        async execute(call) {
          return {
            content: [{ type: "text", text: `ok:${String(call.arguments.path)}` }],
          };
        },
      },
      {
        name: "write",
        description: "write",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
        },
        async execute() {
          return { content: [{ type: "text", text: "written" }] };
        },
      },
    ];

    const selected = selectToolsForExternalMcpBridge(baseTools, {
      nativeWorkspaceTools: true,
    });
    const readRes = selected.find((t) => t.name === MIRA_READ_RESOURCE_TOOL_NAME);
    const writeRes = selected.find((t) => t.name === MIRA_WRITE_RESOURCE_TOOL_NAME);
    expect(readRes).toBeDefined();
    expect(writeRes).toBeDefined();

    for (const prefix of ["team://", "agent://", "contract://", "proc://", "memory://"]) {
      expect(readRes!.description).toContain(prefix);
      expect(writeRes!.description).toContain(prefix);
    }
    expect(readRes!.description).toContain("git://");
    expect(readRes!.description).toContain("issue://");

    const gitErr = await readRes!.execute(
      { id: "c1", arguments: { path: "git://status" } },
      { cwd: "/tmp" },
    );
    expect(gitErr.isError).toBe(true);

    const issueErr = await readRes!.execute(
      { id: "c2", arguments: { path: "issue://3128" } },
      { cwd: "/tmp" },
    );
    expect(issueErr.isError).toBe(true);

    const teamOk = await readRes!.execute(
      { id: "c3", arguments: { path: "team://roles" } },
      { cwd: "/tmp" },
    );
    expect(teamOk.isError).toBeUndefined();
    expect(teamOk.content[0]).toEqual({ type: "text", text: "ok:team://roles" });
  });
});
