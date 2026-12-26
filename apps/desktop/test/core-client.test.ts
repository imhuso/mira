import { describe, expect, it, vi } from "vitest";
import { CoreWsClient } from "../src/lib/core-client.ts";

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  readonly sent: string[] = [];

  constructor(url: string) {
    this.url = url;
  }

  triggerOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({});
  }

  triggerMessage(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  triggerClose(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({});
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

describe("CoreWsClient reliability", () => {
  it("ignores late onclose from a replaced socket so new connection pending requests survive", async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new CoreWsClient({
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const p1 = client.connect("ws://127.0.0.1:4318/ws", "tok-1");
    sockets[0]!.triggerOpen();
    await p1;

    const p2 = client.connect("ws://127.0.0.1:4318/ws", "tok-2");
    sockets[1]!.triggerOpen();
    await p2;

    const reqPromise = client.query({ name: "core.info" });

    // Stale close arrives from socket #0 after socket #1 is active
    sockets[0]!.triggerClose();

    // Reply arrives on socket #1 and resolves normally
    const sentReq = JSON.parse(sockets[1]!.sent[0]!) as { id: number };
    sockets[1]!.triggerMessage({
      jsonrpc: "2.0",
      id: sentReq.id,
      result: { ok: true },
    });

    expect(await reqPromise).toEqual({ ok: true });
    client.disconnect();
  });

  it("rejects RPC requests that exceed requestTimeoutMs", async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new CoreWsClient({
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      requestTimeoutMs: 30,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const p = client.connect("ws://127.0.0.1:4318/ws");
    sockets[0]!.triggerOpen();
    await p;

    await expect(client.query({ name: "core.info" })).rejects.toThrow(
      /timed out/i,
    );
    client.disconnect();
  });

  it("tracks event sequence numbers, deduplicates repeats, and counts gaps", async () => {
    const sockets: FakeWebSocket[] = [];
    const client = new CoreWsClient({
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    const received: number[] = [];
    client.onEvent((ev) => {
      if (ev.seq !== undefined) received.push(ev.seq);
    });

    const p = client.connect("ws://127.0.0.1:4318/ws");
    sockets[0]!.triggerOpen();
    await p;

    sockets[0]!.triggerMessage({
      method: "event",
      params: { seq: 1, topic: "t", timestamp: 1, payload: {} },
    });
    // Duplicate seq=1 is dropped
    sockets[0]!.triggerMessage({
      method: "event",
      params: { seq: 1, topic: "t", timestamp: 2, payload: {} },
    });
    // Jump to seq=4 -> 2 missed events (2, 3)
    sockets[0]!.triggerMessage({
      method: "event",
      params: { seq: 4, topic: "t", timestamp: 3, payload: {} },
    });

    expect(received).toEqual([1, 4]);
    expect(client.getLastEventSeq()).toBe(4);
    expect(client.getMissedEventCount()).toBe(2);
    client.disconnect();
  });

  it("automatically reconnects after unexpected disconnect and fires onReconnect", async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const client = new CoreWsClient({
        autoReconnect: true,
        initialReconnectDelayMs: 50,
        heartbeatIntervalMs: 0,
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
      });

      const onReconnect = vi.fn();
      client.onReconnect(onReconnect);

      const p = client.connect("ws://127.0.0.1:4318/ws", "tok");
      sockets[0]!.triggerOpen();
      await p;

      // Unexpected drop
      sockets[0]!.triggerClose();
      expect(sockets).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(60);
      expect(sockets).toHaveLength(2);
      sockets[1]!.triggerOpen();
      expect(onReconnect).toHaveBeenCalledTimes(1);

      client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it("grants model.provider.login a 630_000ms RPC timeout window", async () => {
    vi.useFakeTimers();
    try {
      const sockets: FakeWebSocket[] = [];
      const client = new CoreWsClient({
        autoReconnect: false,
        heartbeatIntervalMs: 0,
        requestTimeoutMs: 30_000,
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws as unknown as WebSocket;
        },
      });

      const p = client.connect("ws://127.0.0.1:4318/ws");
      sockets[0]!.triggerOpen();
      await p;

      let settled = false;
      const loginCall = client
        .dispatch({
          name: "model.provider.login",
          payload: { providerId: "google-ai-ultra" },
        })
        .finally(() => {
          settled = true;
        });
      // Prevent unhandled rejection warning when advancing past 630s
      loginCall.catch(() => undefined);

      // Still alive at 10 minutes (600_000ms), well past the 30s default
      await vi.advanceTimersByTimeAsync(600_000);
      expect(settled).toBe(false);

      // Times out once 630_000ms elapses
      await vi.advanceTimersByTimeAsync(30_001);
      await expect(loginCall).rejects.toThrow(/630000ms/);
      client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });
});
