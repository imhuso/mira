export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export class UpstreamHttpError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "UpstreamHttpError";
    this.statusCode = statusCode;
  }
}

export interface JsonRpcCallResult {
  readonly id: string | number;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

const DEFAULT_USER_AGENT = "Mira/0.1.0";

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function* iterateSseDataEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let completed = false;

  try {
    while (true) {
      signal?.throwIfAborted?.();
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.search(/\r?\n\r?\n/);
      while (boundary !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        const sepMatch = /^\r?\n\r?\n/.exec(buffer.slice(boundary));
        buffer = buffer.slice(boundary + (sepMatch ? sepMatch[0].length : 2));

        const dataLines: string[] = [];
        for (const line of rawEvent.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length > 0) {
          yield dataLines.join("\n");
        }
        boundary = buffer.search(/\r?\n\r?\n/);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      const dataLines: string[] = [];
      for (const line of buffer.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        yield dataLines.join("\n");
      }
    }
    completed = true;
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

function matchJsonRpcResponse(
  payload: unknown,
  expectedId: string,
): JsonRpcCallResult | undefined {
  const checkOne = (msg: unknown): JsonRpcCallResult | undefined => {
    if (!isPlainRecord(msg) || msg.jsonrpc !== "2.0") return undefined;
    if ("method" in msg) return undefined;
    if (String(msg.id) !== expectedId) return undefined;
    if (isPlainRecord(msg.error)) {
      return {
        id: expectedId,
        error: {
          code: typeof msg.error.code === "number" ? msg.error.code : -32000,
          message:
            typeof msg.error.message === "string"
              ? msg.error.message
              : "MCP error",
          data: msg.error.data,
        },
      };
    }
    if ("result" in msg) {
      return {
        id: expectedId,
        result: msg.result,
      };
    }
    return undefined;
  };

  if (Array.isArray(payload)) {
    for (const item of payload) {
      const hit = checkOne(item);
      if (hit) return hit;
    }
    return undefined;
  }
  return checkOne(payload);
}

export async function callStreamableHttpMcpTool(options: {
  readonly url: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: FetchLike;
  readonly providerLabel: string;
}): Promise<unknown> {
  const reqId = Math.random().toString(36).slice(2, 12);
  const fetchFn = options.fetchImpl ?? fetch;

  const response = await fetchFn(options.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": DEFAULT_USER_AGENT,
      ...(options.headers ?? {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: reqId,
      method: "tools/call",
      params: {
        name: options.toolName,
        arguments: options.args,
      },
    }),
    ...(options.signal ? { signal: options.signal } : {}),
  });

  if (!response.ok) {
    const errText = (await response.text().catch(() => "")).trim();
    if (response.status === 429) {
      throw new UpstreamHttpError(
        `${options.providerLabel} rate limit reached (429); configure an API key for higher limits`,
        429,
      );
    }
    throw new UpstreamHttpError(
      `${options.providerLabel} request failed (${response.status})${errText ? `: ${errText.slice(0, 200)}` : ""}`,
      response.status,
    );
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  let rpc: JsonRpcCallResult | undefined;

  if (contentType.includes("text/event-stream")) {
    if (!response.body) {
      throw new Error(`${options.providerLabel} SSE response has no body`);
    }
    for await (const data of iterateSseDataEvents(
      response.body,
      options.signal,
    )) {
      const trimmed = data.trim();
      if (!trimmed || trimmed === "[DONE]") continue;
      const parsed: unknown = JSON.parse(trimmed);
      const matched = matchJsonRpcResponse(parsed, reqId);
      if (matched) {
        rpc = matched;
        break;
      }
    }
  } else {
    const parsed: unknown = await response.json();
    rpc = matchJsonRpcResponse(parsed, reqId);
  }

  if (!rpc) {
    throw new Error(
      `${options.providerLabel} did not return a matching JSON-RPC result`,
    );
  }
  if (rpc.error) {
    throw new Error(`${options.providerLabel}: ${rpc.error.message}`);
  }
  return rpc.result;
}
