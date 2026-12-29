// @vitest-environment jsdom
import type { DaemonStatus, UpdateStatus } from "@mira/ui-api";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateRestartOverlay } from "../src/components/UpdateRestartOverlay.tsx";
import {
  readRelaunch,
  saveRelaunch,
  takeComposerExtras,
  trackComposerExtras,
} from "../src/lib/update-relaunch.ts";
import { DESKTOP_UI_VERSION, useDaemonStore } from "../src/store/daemon-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { useToastStore } from "../src/store/toast-store.ts";
import { useUpdateStore } from "../src/store/update-store.ts";

const NEXT = "99.0.0";
const status = (extra: Partial<UpdateStatus>): UpdateStatus => ({
  supported: true,
  currentVersion: DESKTOP_UI_VERSION,
  channel: "stable",
  autoCheck: false,
  phase: "idle",
  available: { version: NEXT, url: "", downgrade: false },
  ...extra,
});

const reopen = vi.fn(async () => {});
/** What Core answers to `update.status`; null while it cannot be reached. */
let core: UpdateStatus | null = null;

const connect = (connected: boolean) =>
  useSessionStore.setState({ connectionState: connected ? "connected" : "disconnected" });
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const push = (next: UpdateStatus) =>
  act(async () => {
    core = next;
    useUpdateStore.getState().applyStatus(next);
  });
const overlay = () => screen.queryByTestId("update-restart-overlay");

function mount(resident = true) {
  useDaemonStore.setState({ status: { installed: resident } as DaemonStatus });
  render(createElement(UpdateRestartOverlay));
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(window, { miraShell: { kind: "electron", invoke: async () => undefined, listen: () => () => {} } });
  window.localStorage.clear();
  reopen.mockReset().mockResolvedValue(undefined);
  core = status({});
  useDaemonStore.setState({ reopenDesktopApp: reopen });
  useUpdateStore.setState({
    status: null,
    fetchUpdate: async () => {
      if (!core) return false;
      useUpdateStore.setState({ status: core });
      return true;
    },
  });
  useToastStore.setState({ items: [] });
  connect(true);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Reflect.deleteProperty(window, "miraShell");
});

describe("UpdateRestartOverlay", () => {
  it.each(["restart-required", "switching"] as const)(
    "covers the Core restart after %s and reopens the app once the new Core answers",
    async (phase) => {
      mount();
      await push(status({ phase }));
      await act(async () => connect(false));
      expect(overlay()).not.toBeNull();
      await advance(5_000);
      expect(reopen).not.toHaveBeenCalled();

      core = status({ currentVersion: NEXT, available: undefined });
      await act(async () => connect(true));
      await advance(1_000);
      expect(reopen).toHaveBeenCalledTimes(1);
      expect(readRelaunch()).toBe(NEXT);
      expect(overlay()).not.toBeNull();
    },
  );

  it("does not reopen while the old Core is still answering", async () => {
    mount();
    await push(status({ phase: "restart-required" }));
    await advance(5_000);
    expect(reopen).not.toHaveBeenCalled();
    expect(overlay()).not.toBeNull();
  });

  it("goes away when only the connection dropped while tasks are running", async () => {
    mount();
    await push(status({ phase: "switching" }));
    expect(overlay()).toBeNull();
    await act(async () => connect(false));
    expect(overlay()).not.toBeNull();
    await act(async () => connect(true));
    await advance(1_000);
    expect(overlay()).toBeNull();
    expect(reopen).not.toHaveBeenCalled();
  });

  it("reports a rolled-back update instead of reopening", async () => {
    mount();
    await push(status({ phase: "restart-required" }));
    await act(async () => connect(false));
    core = status({ available: undefined, error: { code: "rolled-back", message: "" } });
    await act(async () => connect(true));
    await advance(1_000);
    expect(overlay()).toBeNull();
    expect(reopen).not.toHaveBeenCalled();
    expect(useToastStore.getState().items).toHaveLength(1);
  });

  it("reports a failed download once, but not an error from an earlier check", async () => {
    const failed = status({ error: { code: "network", message: "" } });
    mount();
    await push(failed);
    expect(useToastStore.getState().items).toHaveLength(0);
    await push(status({ phase: "downloading" }));
    await push(failed);
    await push({ ...failed });
    expect(useToastStore.getState().items).toHaveLength(1);
    expect(overlay()).toBeNull();
  });

  it("reopens right away without the background service, and only once when that fails", async () => {
    reopen.mockRejectedValue(new Error("no"));
    mount(false);
    await push(status({ phase: "restart-required" }));
    await advance(10_000);
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(overlay()).toBeNull();
    expect(readRelaunch()).toBeNull();
  });

  it("gives way to the connection notices when Core stays away", async () => {
    mount();
    await push(status({ phase: "restart-required" }));
    await act(async () => connect(false));
    await advance(60_000);
    expect(overlay()).toBeNull();
  });

  it("covers the new window until it is connected and confirms the version", async () => {
    saveRelaunch(DESKTOP_UI_VERSION);
    connect(false);
    mount();
    expect(overlay()).not.toBeNull();
    await act(async () => connect(true));
    expect(overlay()).toBeNull();
    expect(readRelaunch()).toBeNull();
    expect(useToastStore.getState().items[0]?.message).toContain(DESKTOP_UI_VERSION);
  });

  it("hands unsent attachments to the new window once", () => {
    trackComposerExtras({
      attachments: [
        { id: "a", status: "ready", name: "a.png", path: "/tmp/a.png", previewUrl: "blob:x" },
        { id: "b", status: "saving", name: "b.png" },
      ],
      references: [],
    });
    saveRelaunch(NEXT);
    expect(takeComposerExtras()?.attachments).toEqual([
      { id: "a", status: "ready", name: "a.png", path: "/tmp/a.png" },
    ]);
    expect(takeComposerExtras()).toBeNull();
  });
});
