import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import type { Kernel } from "@mira/kernel";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from "@mira/tool-api";

export const CORE_DEBUG_TOOL_PROVIDER_ID = "mira.core.debug";
const DEFAULT_DAP_TIMEOUT_MS = 10_000;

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

  constructor(id: string, adapter: string, proc: ChildProcess) {
    this.id = id;
    this.adapter = adapter;
    this.proc = proc;

    proc.stdout?.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drainBuffer();
    });

    proc.once("error", (err: Error) => {
      this.closed = true;
      for (const [seq, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(new Error(`DAP adapter process error: ${err.message}`));
        this.pending.delete(seq);
      }
    });

    proc.stdin?.on("error", (err: Error) => {
      this.closed = true;
      for (const [seq, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(new Error(`DAP adapter stdin error: ${err.message}`));
        this.pending.delete(seq);
      }
    });

    proc.once("close", () => {
      this.closed = true;
      for (const [seq, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(new Error("DAP adapter process closed"));
        this.pending.delete(seq);
      }
    });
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
      this.closed = true;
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
    kernel?: Kernel,
  ): Promise<ToolResult> {
    const isEn = isEnglishUiLanguage(
      kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );
    const action =
      typeof args.action === "string" ? args.action.trim().toLowerCase() : "";

    if (action === "list") {
      if (this.sessions.size === 0) {
        return {
          content: [
            {
              type: "text",
              text: isEn ? "No active debug sessions." : "没有活动的调试会话。",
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
      const session = new DapSession(debugId, adapter, proc);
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
              text: isEn
                ? `DAP initialize failed: ${err instanceof Error ? err.message : String(err)}`
                : `DAP 初始化失败：${err instanceof Error ? err.message : String(err)}`,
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
            text: isEn
              ? `Debug session "${debugId}" not found.`
              : `未找到调试会话 "${debugId}"。`,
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
            text: isEn ? `Stopped debug session ${debugId}.` : `已停止调试会话 ${debugId}。`,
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
              text: isEn
                ? `DAP request "${command}" failed: ${err instanceof Error ? err.message : String(err)}`
                : `DAP 请求 "${command}" 失败：${err instanceof Error ? err.message : String(err)}`,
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
          text: isEn ? `Unknown debug action "${action}".` : `未知的调试操作 "${action}"。`,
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
