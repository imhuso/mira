import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type {
  RuntimeCapabilities,
  RuntimeMcpServerSpec,
  RuntimeSessionTool,
  RuntimeSessionToolResult,
} from "@mira/runtime-api";

export const MIRA_TOOLS_MCP_SERVER_NAME = "mira-tools";
export const MIRA_READ_RESOURCE_TOOL_NAME = "mira_read_resource";
export const MIRA_WRITE_RESOURCE_TOOL_NAME = "mira_write_resource";
const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MIRA_TOOLS_TIMEOUT_SECONDS = 86_400;
const SSE_HEARTBEAT_INTERVAL_MS = 20_000;
const LONG_RUNNING_MCP_TOOLS = new Set(["ask", "wait", "mcp_sign_in"]);

/**
 * Workspace file/shell primitive tool names that external runtimes with
 * `capabilities.nativeWorkspaceTools === true` already provide natively.
 */
const WORKSPACE_PRIMITIVE_TOOL_NAMES = new Set([
  "read",
  "write",
  "edit",
  "bash",
  "grep",
  "find",
  "ls",
]);

const MIRA_VIRTUAL_URI_RE =
  /^(?:team|agent|contract|proc|memory):\/\//i;

export const MIRA_SUPPORTED_RESOURCE_PREFIXES = [
  "team://",
  "agent://",
  "contract://",
  "proc://",
  "memory://",
] as const;

function buildVirtualReadTool(readTool: RuntimeSessionTool): RuntimeSessionTool {
  return {
    name: MIRA_READ_RESOURCE_TOOL_NAME,
    label: "Read Mira Resource",
    description:
      "Read a Mira host virtual resource URI. Supported URI prefixes ONLY: team://, agent://, contract://, proc://, memory:// (e.g. team://rigor, team://plan, team://roles, team://sizing, team://guard, team://timeline, agent://<id>/yield, agent://<id>/diff, agent://<id>/files, contract://<id>, proc://<id>, memory://...). Unsupported prefixes (such as git://, issue://, pr://, session://, file://) and local filesystem paths are NOT supported — use your native file-reading or shell tools (e.g. git/gh CLI) instead.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Mira virtual resource URI starting with team://, agent://, contract://, proc://, or memory://.",
        },
        offset: {
          type: "number",
          description: "Optional 1-based starting line number.",
        },
        limit: {
          type: "number",
          description: "Optional maximum number of lines to read.",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
    readOnlyHint: true,
    toolClass: "read-only",
    execute: async (call, ctx) => {
      const target =
        typeof call.arguments.path === "string"
          ? call.arguments.path.trim()
          : "";
      if (!target) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: 'Missing required parameter "path" (expected e.g. {"path": "team://roles"}). Use "path", NOT "uri".',
            },
          ],
        };
      }
      if (!MIRA_VIRTUAL_URI_RE.test(target)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${target}" is not a Mira virtual resource URI (expected team://, agent://, contract://, proc://, or memory://). Use your native file-reading tool for local filesystem paths.`,
            },
          ],
        };
      }
      return readTool.execute(call, ctx);
    },
  };
}

function buildVirtualWriteTool(writeTool: RuntimeSessionTool): RuntimeSessionTool {
  return {
    name: MIRA_WRITE_RESOURCE_TOOL_NAME,
    label: "Write Mira Resource",
    description:
      "Write a Mira host virtual resource URI. Supported URI prefixes ONLY: team://, agent://, contract://, proc://, memory:// (e.g. team://plan, agent://<id>, agent://<id>/fix, contract://<id>, proc://<id>/kill — terminates one teammate or job permanently and discards its isolated worktree; use `stop_work` to stop teammates/jobs while keeping unmerged changes). Unsupported prefixes (such as git://, issue://, pr://, session://, file://) and local filesystem paths are NOT supported — use your native file-editing tool or delegate via `task` in team mode.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Mira virtual resource URI starting with team://, agent://, contract://, proc://, or memory://.",
        },
        content: {
          type: "string",
          description: "Content or message payload to write to the virtual resource.",
        },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    readOnlyHint: false,
    toolClass: "workspace-write",
    execute: async (call, ctx) => {
      const target =
        typeof call.arguments.path === "string"
          ? call.arguments.path.trim()
          : "";
      if (!target) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: 'Missing required parameter "path" (expected e.g. {"path": "team://plan", "content": "..."}). Use "path" and "content", NOT "uri".',
            },
          ],
        };
      }
      if (!MIRA_VIRTUAL_URI_RE.test(target)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${target}" is not a Mira virtual resource URI (expected team://, agent://, contract://, proc://, or memory://). Use your native file-editing tool for local files, or delegate via \`task\` when team mode is on.`,
            },
          ],
        };
      }
      return writeTool.execute(call, ctx);
    },
  };
}

/**
 * Selects the session tools to expose over the local HTTP MCP bridge for an
 * external runtime (`inProcessTools === false`).
 *
 * When the runtime declares `nativeWorkspaceTools === true`, workspace file and
 * shell primitives (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) are
 * omitted so they do not collide with the runtime's own native tools, while
 * Mira host tools (team orchestration, ask, memory, plugins) and dedicated
 * virtual-resource tools (`mira_read_resource`, `mira_write_resource`) are kept.
 */
export function selectToolsForExternalMcpBridge(
  tools: readonly RuntimeSessionTool[],
  capabilities?: Pick<RuntimeCapabilities, "nativeWorkspaceTools">,
): readonly RuntimeSessionTool[] {
  if (capabilities?.nativeWorkspaceTools !== true) {
    return tools;
  }
  const out: RuntimeSessionTool[] = [];
  let readTool: RuntimeSessionTool | undefined;
  let writeTool: RuntimeSessionTool | undefined;
  const seenNames = new Set<string>();

  for (const tool of tools) {
    if (tool.name === "read") {
      readTool = tool;
      continue;
    }
    if (tool.name === "write") {
      writeTool = tool;
      continue;
    }
    if (WORKSPACE_PRIMITIVE_TOOL_NAMES.has(tool.name)) {
      continue;
    }
    seenNames.add(tool.name);
    out.push(tool);
  }

  if (readTool && !seenNames.has(MIRA_READ_RESOURCE_TOOL_NAME)) {
    out.push(buildVirtualReadTool(readTool));
  }
  if (writeTool && !seenNames.has(MIRA_WRITE_RESOURCE_TOOL_NAME)) {
    out.push(buildVirtualWriteTool(writeTool));
  }
  return out;
}

interface SessionToolRegistration {
  cwd: string;
  tools: Map<string, RuntimeSessionTool>;
  generation: number;
}

export interface RegisterMcpSessionOptions {
  /**
   * Optional stable hex key for this session's MCP endpoint (`/mcp/<sessionKey>`).
   * Reusing the same key across idle release / resume keeps the MCP URL and
   * client-side server alias stable so enabled tools and prompt caches stay intact.
   */
  readonly sessionKey?: string;
  /** Optional per-call timeout hint (seconds) advertised on the MCP server spec. */
  readonly timeoutSeconds?: number;
}

export interface RegisteredMcpSession {
  readonly sessionKey: string;
  readonly spec: RuntimeMcpServerSpec;
  updateTools(tools: readonly RuntimeSessionTool[]): void;
  dispose(): void;
}

export function deriveStableMcpSessionKey(sessionId: string): string {
  return crypto.createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
}

function toMcpContent(
  result: RuntimeSessionToolResult,
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const part of result.content) {
    if (part.type === "text") {
      out.push({ type: "text", text: part.text });
    } else if (part.type === "json") {
      out.push({ type: "text", text: JSON.stringify(part.data) });
    } else if (part.type === "resource") {
      out.push({
        type: "resource",
        resource: {
          uri: part.uri,
          ...(part.mimeType ? { mimeType: part.mimeType } : {}),
          ...(part.text !== undefined ? { text: part.text } : {}),
        },
      });
    }
  }
  return out;
}

/**
 * Localhost-only HTTP MCP server that exposes Core's per-session Mira tools
 * (including memory tools: retain / recall / reflect) to external
 * out-of-process runtimes over Streamable HTTP JSON-RPC 2.0.
 */
export class LocalMcpBridgeServer {
  private readonly token = crypto.randomBytes(24).toString("hex");
  private readonly sessions = new Map<string, SessionToolRegistration>();
  private nextGeneration = 1;
  private lifecycleGeneration = 0;
  private closed = false;
  private server?: http.Server;
  private startPromise?: Promise<number>;
  private port?: number;

  private async ensureStarted(): Promise<number> {
    if (this.closed) {
      throw new Error("Local MCP bridge server is closed");
    }
    if (this.port !== undefined) {
      return this.port;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    const gen = this.lifecycleGeneration;
    this.startPromise = new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleRequest(req, res).catch(() => {
          if (!res.writableEnded && !res.destroyed) {
            try {
              if (!res.headersSent) {
                res.writeHead(500, { "Content-Type": "application/json" });
              }
              res.end(JSON.stringify({ error: "Internal Server Error" }));
            } catch {
              // ignore
            }
          }
        });
      });
      // Interactive tools like `ask` and `wait` may block indefinitely waiting
      // for human confirmation; disable Node's default 5-minute request timeout.
      server.requestTimeout = 0;
      server.setTimeout(0);
      server.once("error", (err) => {
        if (this.lifecycleGeneration === gen) {
          this.startPromise = undefined;
        }
        reject(err);
      });
      server.listen(0, "127.0.0.1", () => {
        if (this.closed || this.lifecycleGeneration !== gen) {
          server.close(() => {
            reject(new Error("Local MCP bridge server closed during startup"));
          });
          return;
        }
        const addr = server.address() as AddressInfo | null;
        if (!addr || typeof addr.port !== "number") {
          this.startPromise = undefined;
          server.close(() => {
            reject(new Error("Failed to bind local MCP bridge server"));
          });
          return;
        }
        this.server = server;
        this.port = addr.port;
        resolve(addr.port);
      });
    });
    return this.startPromise;
  }

  async registerSession(
    cwd: string,
    tools: readonly RuntimeSessionTool[],
    options?: RegisterMcpSessionOptions,
  ): Promise<RegisteredMcpSession> {
    const port = await this.ensureStarted();
    const requestedKey = options?.sessionKey?.trim();
    const sessionKey =
      requestedKey && /^[a-f0-9]+$/i.test(requestedKey)
        ? requestedKey.toLowerCase()
        : crypto.randomBytes(12).toString("hex");
    const toolMap = new Map<string, RuntimeSessionTool>();
    for (const tool of tools) {
      toolMap.set(tool.name, tool);
    }
    const generation = this.nextGeneration++;
    this.sessions.set(sessionKey, { cwd, tools: toolMap, generation });

    const timeoutSeconds =
      typeof options?.timeoutSeconds === "number" &&
      Number.isFinite(options.timeoutSeconds) &&
      options.timeoutSeconds > 0
        ? Math.floor(options.timeoutSeconds)
        : DEFAULT_MIRA_TOOLS_TIMEOUT_SECONDS;

    const spec: RuntimeMcpServerSpec = {
      name: MIRA_TOOLS_MCP_SERVER_NAME,
      transport: "http",
      url: `http://127.0.0.1:${port}/mcp/${sessionKey}`,
      headers: {
        Authorization: `Bearer ${this.token}`,
      },
      timeoutSeconds,
    };

    return {
      sessionKey,
      spec,
      updateTools: (nextTools: readonly RuntimeSessionTool[]) => {
        const reg = this.sessions.get(sessionKey);
        if (!reg || reg.generation !== generation) return;
        const nextMap = new Map<string, RuntimeSessionTool>();
        for (const tool of nextTools) {
          nextMap.set(tool.name, tool);
        }
        reg.tools = nextMap;
      },
      dispose: () => {
        const current = this.sessions.get(sessionKey);
        if (current && current.generation === generation) {
          this.sessions.delete(sessionKey);
        }
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.lifecycleGeneration++;
    this.sessions.clear();
    const server = this.server;
    const pendingStart = this.startPromise;
    this.server = undefined;
    this.port = undefined;
    this.startPromise = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      return;
    }
    if (pendingStart) {
      await pendingStart.catch(() => {});
    }
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const authHeader = req.headers.authorization;
    if (authHeader !== `Bearer ${this.token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Bad Request" }));
      return;
    }
    const match = /^\/mcp\/([a-f0-9]+)$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not Found" }));
      return;
    }
    const sessionKey = match[1]!;
    const reg = this.sessions.get(sessionKey);

    if (req.method === "DELETE") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method Not Allowed" }));
      return;
    }

    let rawBody: string;
    try {
      rawBody = await this.readBody(req);
    } catch (err: unknown) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : "Payload too large",
        }),
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }),
      );
      return;
    }

    if (!reg) {
      // Silently accept stale client notifications (e.g. `notifications/roots/list_changed`)
      // for an idle-released session so the MCP client does not tear down the server entry.
      const isNotificationOnly = Array.isArray(parsed)
        ? parsed.length > 0 && parsed.every((item) => this.isJsonRpcNotification(item))
        : this.isJsonRpcNotification(parsed);
      if (isNotificationOnly) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Session not found" }));
      return;
    }

    if (Array.isArray(parsed)) {
      const responses: unknown[] = [];
      for (const item of parsed) {
        const resp = await this.handleJsonRpcMessage(reg, item);
        if (resp !== null) {
          responses.push(resp);
        }
      }
      if (responses.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(responses));
      return;
    }

    if (this.shouldStreamToolCall(req, parsed)) {
      await this.handleStreamingToolCall(reg, parsed as Record<string, unknown>, res);
      return;
    }

    const response = await this.handleJsonRpcMessage(reg, parsed);
    if (response === null) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(response));
  }

  private isJsonRpcNotification(raw: unknown): boolean {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return false;
    }
    const rec = raw as Record<string, unknown>;
    return (
      typeof rec.method === "string" &&
      rec.id === undefined &&
      rec.method.startsWith("notifications/")
    );
  }

  private shouldStreamToolCall(
    req: http.IncomingMessage,
    raw: unknown,
  ): boolean {
    const accept = String(req.headers.accept ?? "").toLowerCase();
    if (!accept.includes("text/event-stream")) {
      return false;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return false;
    }
    const msg = raw as {
      id?: unknown;
      method?: unknown;
      params?: { readonly name?: unknown; readonly _meta?: { readonly progressToken?: unknown } };
    };
    if (msg.method !== "tools/call" || msg.id === undefined) {
      return false;
    }
    const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
    const hasProgressToken = msg.params?._meta?.progressToken !== undefined;
    return hasProgressToken || LONG_RUNNING_MCP_TOOLS.has(toolName);
  }

  private async handleStreamingToolCall(
    reg: SessionToolRegistration,
    msg: Record<string, unknown>,
    res: http.ServerResponse,
  ): Promise<void> {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.flushHeaders?.();

    const params =
      typeof msg.params === "object" && msg.params !== null
        ? (msg.params as {
            readonly name?: unknown;
            readonly _meta?: { readonly progressToken?: unknown };
          })
        : undefined;
    const progressToken = params?._meta?.progressToken;
    const toolName = typeof params?.name === "string" ? params.name : "tool";

    let closed = false;
    let progressTick = 0;
    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded) {
        return;
      }
      progressTick += 1;
      if (progressToken !== undefined) {
        const notification = {
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: {
            progressToken,
            progress: progressTick,
            message: `Waiting for ${toolName}...`,
          },
        };
        res.write(`event: message\ndata: ${JSON.stringify(notification)}\n\n`);
      } else {
        res.write(`: keepalive ${progressTick}\n\n`);
      }
    }, SSE_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    res.on("close", () => {
      closed = true;
      clearInterval(heartbeat);
    });

    try {
      const response = await this.handleJsonRpcMessage(reg, msg);
      clearInterval(heartbeat);
      if (!closed && !res.writableEnded) {
        if (response !== null) {
          res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
        }
        res.end();
      }
    } catch (err: unknown) {
      clearInterval(heartbeat);
      if (!closed && !res.writableEnded) {
        const message = err instanceof Error ? err.message : String(err);
        const errResp = {
          jsonrpc: "2.0",
          id: msg.id ?? null,
          error: { code: -32000, message },
        };
        res.write(`event: message\ndata: ${JSON.stringify(errResp)}\n\n`);
        res.end();
      }
    }
  }

  private async handleJsonRpcMessage(
    reg: SessionToolRegistration,
    raw: unknown,
  ): Promise<Record<string, unknown> | null> {
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray(raw) ||
      typeof (raw as Record<string, unknown>).method !== "string"
    ) {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      };
    }

    const msg = raw as {
      id?: string | number | null;
      method: string;
      params?: Record<string, unknown>;
    };
    const isNotification = msg.id === undefined;

    if (
      msg.method === "notifications/initialized" ||
      msg.method === "notifications/cancelled" ||
      (isNotification && msg.method.startsWith("notifications/"))
    ) {
      return null;
    }

    if (msg.method === "server/discover") {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: MIRA_TOOLS_MCP_SERVER_NAME,
            version: "1.0.0",
          },
        },
      };
    }

    if (msg.method === "initialize") {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: MIRA_TOOLS_MCP_SERVER_NAME,
            version: "1.0.0",
          },
        },
      };
    }

    if (msg.method === "ping") {
      if (isNotification) return null;
      return { jsonrpc: "2.0", id: msg.id, result: {} };
    }

    if (msg.method === "tools/list") {
      if (isNotification) return null;
      const tools = [...reg.tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.label || t.readOnlyHint !== undefined
          ? {
              annotations: {
                ...(t.label ? { title: t.label } : {}),
                ...(t.readOnlyHint !== undefined
                  ? { readOnlyHint: t.readOnlyHint }
                  : {}),
              },
            }
          : {}),
      }));
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools },
      };
    }

    if (msg.method === "tools/call") {
      if (isNotification) return null;
      const params = msg.params ?? {};
      const name = typeof params.name === "string" ? params.name : "";
      const tool = reg.tools.get(name);
      if (!tool) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: `Unknown tool "${name}"` },
        };
      }
      const args =
        typeof params.arguments === "object" &&
        params.arguments !== null &&
        !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = await tool.execute(
          { id: String(msg.id ?? crypto.randomUUID()), arguments: args },
          { cwd: reg.cwd },
        );
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: toMcpContent(result),
            ...(result.details ? { structuredContent: result.details } : {}),
            ...(result.isError ? { isError: true } : {}),
          },
        };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [{ type: "text", text: message }],
            isError: true,
          },
        };
      }
    }

    if (isNotification) {
      return null;
    }
    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          req.destroy();
          reject(new Error("Request body exceeds maximum size"));
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
      req.on("error", reject);
    });
  }
}
