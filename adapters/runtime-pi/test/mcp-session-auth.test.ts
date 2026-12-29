import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { MCP_SIGN_IN_TOOL_NAME } from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import { createPiRuntime } from "../src/index.ts";
import { PiMcpCredentialStore } from "../src/pi-mcp-oauth.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  validTokens.clear();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const validTokens = new Set<string>();

/** Remote MCP server that rejects every request without a valid bearer token. */
async function startProtectedMcp(): Promise<string> {
  let base = "";
  base = await listen(async (req, res) => {
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
      return json(200, { resource: `${base}/mcp`, authorization_servers: [base] });
    }
    if (req.url !== "/mcp") return json(404, {});
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!validTokens.has(token)) {
      return json(401, { error: "unauthorized" }, {
        "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
      });
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      return res.end();
    }
    const rpc = JSON.parse(await readBody(req)) as { id?: number; method: string };
    const reply = (result: unknown) => json(200, { jsonrpc: "2.0", id: rpc.id, result });
    if (rpc.method === "initialize") {
      return reply({
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock", version: "1.0.0" },
      });
    }
    if (rpc.method === "tools/list") {
      return reply({ tools: [{ name: "whoami", inputSchema: { type: "object", properties: {} } }] });
    }
    if (rpc.method === "tools/call") return reply({ content: [{ type: "text", text: "me" }] });
    if (rpc.id === undefined) {
      res.writeHead(202);
      return res.end();
    }
    return json(200, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "no" } });
  });
  return `${base}/mcp`;
}

/** Model endpoint that calls the given tools one per step, then ends the turn. */
async function startModel(steps: readonly string[]): Promise<{
  baseUrl: string;
  tools: string[][];
  bodies: string[];
}> {
  const tools: string[][] = [];
  const bodies: string[] = [];
  const baseUrl = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req)) as { tools?: { name: string }[] };
    const step = steps[tools.length];
    bodies.push(JSON.stringify(body));
    tools.push((body.tools ?? []).map((t) => t.name));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (ev: { type: string }) =>
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    const start = (extra: object) => send({ type: "content_block_start", index: 0, ...extra } as never);
    send({
      type: "message_start",
      message: {
        id: `m${tools.length}`, type: "message", role: "assistant", model: "m", content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      },
    } as never);
    start({
      content_block: step
        ? { type: "tool_use", id: `t${tools.length}`, name: step, input: {} }
        : { type: "text", text: "" },
    });
    if (!step) {
      send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } as never);
    }
    send({ type: "content_block_stop", index: 0 } as never);
    send({
      type: "message_delta",
      delta: { stop_reason: step ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    } as never);
    send({ type: "message_stop" });
    res.end();
  });
  return { baseUrl, tools, bodies };
}

const WHOAMI = "mcp__cloud_api__whoami";

async function startSession(steps: readonly string[], options: { signedIn: boolean }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mcp-session-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mcpUrl = await startProtectedMcp();
  const model = await startModel(steps);
  const rt = createPiRuntime({ agentDir: dir });
  rt.registerModelProvider({
    id: "mock",
    label: "Mock",
    api: "anthropic-messages",
    baseUrl: model.baseUrl,
    requiresApiKey: false,
    apiKey: async () => undefined,
    models: [
      {
        id: "m", name: "m", provider: "mock", api: "anthropic-messages",
        contextWindow: 200_000, maxOutputTokens: 4_096,
      },
    ],
  });
  const signIn = async (token: string) => {
    validTokens.clear();
    validTokens.add(token);
    await new PiMcpCredentialStore(dir).forServer("cloud-api", mcpUrl).save({
      serverUrl: mcpUrl,
      tokens: { access_token: token, token_type: "Bearer" },
    });
  };
  if (options.signedIn) await signIn("first");
  const reconnected: (readonly string[])[] = [];
  const tool = (name: string, run: () => Promise<void> | void) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
    execute: async () => {
      await run();
      return { content: [{ type: "text" as const, text: "ok" }] };
    },
  });
  const session = await rt.createSession({
    cwd: dir,
    model: { provider: "mock", id: "m" },
    permissionMode: "turbo",
    mcpServers: [{ name: "cloud-api", transport: "http", url: mcpUrl }],
    tools: [
      tool("expire", () => validTokens.clear()),
      tool(MCP_SIGN_IN_TOOL_NAME, async () => {
        await signIn("fresh");
        reconnected.push((await session.reconnectMcpServer?.("cloud-api")) ?? []);
      }),
      tool("reconnect_only", async () => {
        reconnected.push((await session.reconnectMcpServer?.("cloud-api")) ?? []);
      }),
    ],
  });
  cleanups.push(() => session.dispose());
  for await (const _event of session.prompt({ text: "go" })) {
    // drain
  }
  return { model, reconnected };
}

describe("MCP sign-in during a live PI session", () => {
  it("names the waiting server up front and offers its tools to the very next request", async () => {
    const { model, reconnected } = await startSession([MCP_SIGN_IN_TOOL_NAME, WHOAMI], {
      signedIn: false,
    });
    expect(model.bodies[0]).toContain("- cloud-api");
    expect(model.tools[0]).not.toContain(WHOAMI);
    expect(reconnected).toEqual([[WHOAMI]]);
    expect(model.tools[1]).toContain(WHOAMI);
    expect(model.bodies[2]).toContain('"me"');
  }, 30_000);

  it("points an expired sign-in at the tool and recovers in the same turn", async () => {
    const { model, reconnected } = await startSession(
      ["expire", WHOAMI, MCP_SIGN_IN_TOOL_NAME, WHOAMI],
      { signedIn: true },
    );
    expect(model.bodies[0]).not.toContain("mcp_sign_in_required");
    expect(model.bodies[2]).toContain("requires the user to sign in again");
    expect(model.bodies[2]).not.toContain("Run /mcp");
    expect(reconnected).toEqual([[WHOAMI]]);
    expect(model.bodies[4]).toContain('"me"');
  }, 30_000);

  it("reports no tools promptly when the server still refuses the credentials", async () => {
    const { reconnected } = await startSession(["reconnect_only"], { signedIn: false });
    expect(reconnected).toEqual([[]]);
  }, 10_000);
});
