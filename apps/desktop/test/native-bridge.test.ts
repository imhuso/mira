import { describe, expect, it, vi } from "vitest";
import {
  dispatchNativeEvent,
  getNativeBootstrap,
  installNativeDispatch,
  isNativeTokenRevoked,
  nativeBridge,
  onNativeEvent,
  parseNativeEvent,
  shouldReconnectOnNativeConnection,
} from "../src/lib/native-bridge.ts";

describe("native bridge", () => {
  it("is a no-op outside the native shell", () => {
    expect(getNativeBootstrap()).toBeNull();
    nativeBridge.badge(3);
  });

  it("reads the injected bootstrap and posts messages", () => {
    const postMessage = vi.fn();
    const w = globalThis as unknown as Record<string, unknown>;
    const prevWindow = w.window;
    w.window = {
      __MIRA_NATIVE__: { wsUrl: "ws://h:1/ws", token: "t", platform: "ios", deviceId: "d" },
      webkit: { messageHandlers: { mira: { postMessage } } },
    };
    try {
      expect(getNativeBootstrap()).toMatchObject({ wsUrl: "ws://h:1/ws", token: "t", deviceId: "d" });
      nativeBridge.badge(2.7);
      nativeBridge.haptic("approve");
      expect(postMessage).toHaveBeenNthCalledWith(1, { type: "badge", count: 2 });
      expect(postMessage).toHaveBeenNthCalledWith(2, { type: "haptic", kind: "approve" });
    } finally {
      w.window = prevWindow;
    }
  });

  it("validates native events, queues early ones and tracks revocation", () => {
    expect(parseNativeEvent({ type: "navigate" })).toBeNull();
    expect(parseNativeEvent({ type: "connection", state: "bogus" })).toBeNull();
    for (const state of ["online", "offline", "connected", "reconnecting", "changed"] as const) {
      expect(parseNativeEvent({ type: "connection", state })).toEqual({ type: "connection", state });
    }
    expect(shouldReconnectOnNativeConnection("online")).toBe(true);
    expect(shouldReconnectOnNativeConnection("changed")).toBe(true);
    expect(shouldReconnectOnNativeConnection("reconnecting")).toBe(true);
    expect(shouldReconnectOnNativeConnection("offline")).toBe(false);
    expect(shouldReconnectOnNativeConnection("connected")).toBe(false);

    dispatchNativeEvent({ type: "navigate", route: "/inbox" });
    const seen: unknown[] = [];
    const off = onNativeEvent((e) => seen.push(e));
    expect(seen).toEqual([{ type: "navigate", route: "/inbox" }]);
    dispatchNativeEvent({ type: "tokenRevoked" });
    expect(seen.at(-1)).toEqual({ type: "tokenRevoked" });
    expect(isNativeTokenRevoked()).toBe(true);
    off();
  });

  it("subscribes to window.__MIRA_NATIVE_EVENTS__ and flushes early queued events", () => {
    const queue: unknown[] = [{ type: "navigate", route: "/session/early-1" }];
    const listeners: Array<(ev: unknown) => void> = [];
    const w = globalThis as unknown as Record<string, unknown>;
    const prevWindow = w.window;
    w.window = {
      __MIRA_NATIVE_EVENTS__: {
        on(fn: (ev: unknown) => void) {
          listeners.push(fn);
          while (queue.length > 0) fn(queue.shift());
          return () => {
            const idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
        emit(ev: unknown) {
          for (const fn of listeners) fn(ev);
        },
      },
    };
    try {
      const seen: unknown[] = [];
      const off = onNativeEvent((e) => seen.push(e));
      installNativeDispatch();
      expect(seen).toEqual([{ type: "navigate", route: "/session/early-1" }]);
      (w.window as { __MIRA_NATIVE_EVENTS__: { emit: (ev: unknown) => void } }).__MIRA_NATIVE_EVENTS__.emit({
        type: "connection",
        state: "reconnecting",
      });
      expect(seen).toEqual([
        { type: "navigate", route: "/session/early-1" },
        { type: "connection", state: "reconnecting" },
      ]);
      off();
    } finally {
      w.window = prevWindow;
    }
  });
});
