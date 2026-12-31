import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from "@mira/tool-api";
import { refuseUntrustedTool } from "./untrusted-tools.ts";

export const CORE_DEBUG_TOOL_PROVIDER_ID = "mira.core.debug";
const DEFAULT_DAP_TIMEOUT_MS = 10_000;
const MAX_DAP_BUFFER_BYTES = 8 * 1024 * 1024;

interface DapMessage {
  readonly seq: number;
  readonly type: "request" | "response" | "event";
  readonly command?: string;
  readonly request_seq?: number;
  readonly success?: boolean;
  readonly message?: string;
  readonly body?: unknown;
  readonly event?: string;
}

class DapSession {
  readonly id: string;
  readonly adapter: string;
  private readonly proc: ChildProcess;
  private nextSeq = 1;
  private buffer = Buffer.alloc(0);
  private readonly pending = new Map<
    number,
    {
      resolve: (msg: DapMessage) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  readonly events: DapMessage[] = [];
  closed = false;
  private readonly onClose?: () => void;

  constructor(id: string, adapter: string, proc: ChildProcess, onClose?: () => void) {
    this.id = id;
    this.adapter = adapter;
    this.proc = proc;
    this.onClose = onClose;

    // Drain stderr so the DAP adapter never deadlocks on a full OS pipe buffer.
    proc.stderr?.on("error", () => {});
    proc.stderr?.resume();

    proc.stdout?.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      if (this.buffer.length + chunk.length > MAX_DAP_BUFFER_BYTES) {
        this.buffer = Buffer.alloc(0);
        this.failAndClose(
          new Error(`DAP adapter stdout buffer exceeded ${MAX_DAP_BUFFER_BYTES} bytes`),
        );
        try {
          this.proc.kill();
        } catch {
          // ignore
        }
        return;
      }
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drainBuffer();
    });

    proc.once("error", (err: Error) => {
      this.failAndClose(new Error(`DAP adapter process error: ${err.message}`));
    });

    proc.stdin?.on("error", (err: Error) => {
      this.failAndClose(new Error(`DAP adapter stdin error: ${err.message}`));
    });

    proc.once("close", () => {
      this.failAndClose(new Error("DAP adapter process closed"));
    });
  }

  private failAndClose(err: Error): void {
    const wasClosed = this.closed;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    for (const [seq, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(seq);
    }
    if (!wasClosed) {
      this.onClose?.();
    }
  }

  private drainBuffer(): void {
    while (true) {
      const sepIdx = this.buffer.indexOf("\r\n\r\n");
      if (sepIdx === -1) return;
      const header = this.buffer.subarray(0, sepIdx).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        this.buffer = this.buffer.subarray(sepIdx + 4);
        continue;
      }
      const len = Number.parseInt(m[1]!, 10);
      if (!Number.isFinite(len) || len < 0 || len > MAX_DAP_BUFFER_BYTES) {
        this.failAndClose(new Error(`DAP adapter sent invalid Content-Length (${m[1]})`));
        try {
          this.proc.kill();
        } catch {
          // ignore
        }
        return;
      }
      const bodyStart = sepIdx + 4;
      if (this.buffer.length < bodyStart + len) return;
      const rawBody = this.buffer.subarray(bodyStart, bodyStart + len).toString("utf8");
      this.buffer = this.buffer.subarray(bodyStart + len);
      try {
        const msg = JSON.parse(rawBody) as DapMessage;
        if (msg.type === "response" && typeof msg.request_seq === "number") {
          const req = this.pending.get(msg.request_seq);
          if (req) {
            clearTimeout(req.timer);
            this.pending.delete(msg.request_seq);
            req.resolve(msg);
          }
        } else if (msg.type === "event") {
          this.events.push(msg);
          if (this.events.length > 200) {
            this.events.shift();
          }
        }
      } catch {
        // Ignore malformed frame
      }
    }
  }

  sendRequest(
    command: string,
    args?: Record<string, unknown>,
    timeoutMs = DEFAULT_DAP_TIMEOUT_MS,
  ): Promise<DapMessage> {
    if (this.closed || !this.proc.stdin) {
      return Promise.reject(new Error("DAP session is closed"));
    }
    const seq = this.nextSeq++;
    const payload = JSON.stringify({
      seq,
      type: "request",
      command,
      ...(args ? { arguments: args } : {}),
    });
    const frame = `Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`;
    return new Promise<DapMessage>((resolve, reject) => {
      if (this.closed || !this.proc.stdin || this.proc.stdin.destroyed || !this.proc.stdin.writable) {
        reject(new Error("DAP adapter stdin is closed"));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        reject(new Error(`DAP request "${command}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(seq, { resolve, reject, timer });
      this.proc.stdin.write(frame, "utf8", (err) => {
        if (err) {
          const req = this.pending.get(seq);
          if (req) {
            clearTimeout(req.timer);
            this.pending.delete(seq);
            req.reject(new Error(`DAP stdin write failed: ${err.message}`));
          }
        }
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.closed) {
      await this.sendRequest("disconnect", { terminateDebuggee: true }, 1500).catch(
        () => {},
      );
      this.proc.kill();
      this.failAndClose(new Error("DAP session stopped"));
    }
  }
}

export const DEBUG_TOOL_DEFINITION: ToolDefinition = {
  name: "debug",
  description:
    "Control a DAP stdio debug session (`start`, `request`, `events`, `stop`, `list`).",
  inputSchema: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["start", "request", "events", "stop", "list"],
      },
      debugId: { type: "string" },
      adapter: { type: "string", description: "DAP executable for `start`." },
      adapterArgs: { type: "array", items: { type: "string" } },
      command: { type: "string", description: "DAP command for `request`." },
      arguments: { type: "object" },
    },
  },
  annotations: {
    title: "Debug (DAP)",
    readOnlyHint: false,
  },
  toolClass: "exec",
};

export class DebugSessionManager {
  private readonly sessions = new Map<string, DapSession>();

  async execute(
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
    _kernel?: Kernel,
  ): Promise<ToolResult> {
    if (ctx?.metadata?.untrustedOrigin === true) return refuseUntrustedTool("debug");
    const action =
      typeof args.action === "string" ? args.action.trim().toLowerCase() : "";

    if (action === "list") {
      if (this.sessions.size === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No active debug sessions.",
            },
          ],
        };
      }
      const lines = Array.from(this.sessions.values()).map(
        (s) => `${s.id} [${s.closed ? "closed" : "active"}] adapter=${s.adapter} events=${s.events.length}`,
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    if (action === "start") {
      const adapter = typeof args.adapter === "string" ? args.adapter.trim() : "";
      if (!adapter) {
        return {
          content: [{ type: "text", text: 'debug start requires "adapter" executable path/name.' }],
          isError: true,
        };
      }
      const adapterArgs = Array.isArray(args.adapterArgs)
        ? args.adapterArgs.filter((a): a is string => typeof a === "string")
        : [];
      const debugId = `dbg_${crypto.randomUUID().slice(0, 8)}`;
      const proc = spawn(adapter, adapterArgs, {
        cwd: ctx?.cwd ?? process.cwd(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      const session = new DapSession(debugId, adapter, proc, () => {
        if (this.sessions.get(debugId) === session) {
          this.sessions.delete(debugId);
        }
      });
      this.sessions.set(debugId, session);
      try {
        const initRes = await session.sendRequest("initialize", {
          clientID: "mira",
          clientName: "Mira",
          adapterID: debugId,
          linesStartAt1: true,
          columnsStartAt1: true,
          pathFormat: "path",
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { debugId, initialized: initRes.success !== false, capabilities: initRes.body ?? {} },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        await session.stop();
        this.sessions.delete(debugId);
        return {
          content: [
            {
              type: "text",
              text: `DAP initialize failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }

    const debugId = typeof args.debugId === "string" ? args.debugId.trim() : "";
    const session = this.sessions.get(debugId);
    if (!session) {
      return {
        content: [
          {
            type: "text",
            text: `Debug session "${debugId}" not found.`,
          },
        ],
        isError: true,
      };
    }

    if (action === "events") {
      const snapshot = session.events.splice(0, session.events.length);
      return {
        content: [{ type: "text", text: JSON.stringify(snapshot, null, 2) }],
      };
    }

    if (action === "stop") {
      await session.stop();
      this.sessions.delete(debugId);
      return {
        content: [
          {
            type: "text",
            text: `Stopped debug session ${debugId}.`,
          },
        ],
      };
    }

    if (action === "request") {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (!command) {
        return {
          content: [{ type: "text", text: 'debug request requires "command".' }],
          isError: true,
        };
      }
      const reqArgs =
        args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : undefined;
      try {
        const res = await session.sendRequest(command, reqArgs);
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          ...(res.success === false ? { isError: true } : {}),
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `DAP request "${command}" failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }

    return {
      content: [
        {
          type: "text",
          text: `Unknown debug action "${action}".`,
        },
      ],
      isError: true,
    };
  }

  async disposeAll(): Promise<void> {
    for (const session of this.sessions.values()) {
      await session.stop();
    }
    this.sessions.clear();
  }
}

export function registerCoreDebugTool(kernel: Kernel): DebugSessionManager {
  const existing = kernel.services.tryGet<DebugSessionManager>("debugTool");
  if (existing) return existing;
  const manager = new DebugSessionManager();
  kernel.services.register("debugTool", manager, "core");
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    {
      id: CORE_DEBUG_TOOL_PROVIDER_ID,
      listTools: () => [DEBUG_TOOL_DEFINITION],
      callTool: (call: ToolCall, ctx?: ToolContext) =>
        manager.execute(call.arguments, ctx, kernel),
    },
    "core",
  );
  return manager;
}
