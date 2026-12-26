// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "../src/components/Composer.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import {
  getCoreClient,
  useSessionStore,
} from "../src/store/session-store.ts";
import { useToastStore } from "../src/store/toast-store.ts";

describe("Composer connection notice & RPC error isolation", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useToastStore.setState({ items: [] });
    useSessionStore.setState({
      connectionState: "disconnected",
      connectionError: null,
      lastActionError: null,
      nextRetryAt: null,
      activeSessionId: null,
      sessions: [],
    });
  });

  it("never renders the disconnect banner while connected, even if an error string exists", () => {
    useSessionStore.setState({
      connectionState: "connected",
      connectionError: "Stale error",
      lastActionError: "Model switch failed",
      nextRetryAt: null,
    });

    const { container } = render(
      createElement(TooltipProvider, null, createElement(Composer)),
    );
    const text = container.textContent ?? "";

    expect(text).not.toContain(i18n.t("composer.disconnected"));
    expect(text).not.toContain(i18n.t("composer.reconnectNow"));
  });

  it("renders the disconnect banner and reconnect button when actually disconnected", () => {
    useSessionStore.setState({
      connectionState: "disconnected",
      connectionError: "WebSocket closed",
      nextRetryAt: null,
    });

    const { container } = render(
      createElement(TooltipProvider, null, createElement(Composer)),
    );
    const text = container.textContent ?? "";

    expect(text).toContain(i18n.t("composer.disconnected"));
    expect(text).toContain(i18n.t("composer.reconnectNow"));
  });

  it("records ordinary session RPC failures in lastActionError + toast without polluting connectionError", async () => {
    const client = getCoreClient();
    const dispatchSpy = vi
      .spyOn(client, "dispatch")
      .mockRejectedValue(new Error("RPC method unsupported on older core"));

    useSessionStore.setState({
      connectionState: "connected",
      connectionError: null,
      lastActionError: null,
      activeSessionId: "s-live-1",
      sessions: [
        {
          id: "s-live-1",
          runtimeId: "pi",
          cwd: "/tmp/demo",
          status: "idle",
          createdAt: 1,
        },
      ],
    });

    await useSessionStore
      .getState()
      .setSelectedModel({ provider: "demo", id: "demo-model" });

    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    expect(useSessionStore.getState().connectionError).toBeNull();
    expect(useSessionStore.getState().lastActionError).toBe(
      "RPC method unsupported on older core",
    );
    expect(useToastStore.getState().items.length).toBeGreaterThan(0);

    const created = await useSessionStore.getState().createSession("/tmp/demo");
    expect(created).toBeNull();
    expect(useSessionStore.getState().connectionError).toBeNull();
    expect(useSessionStore.getState().lastActionError).toBe(
      "RPC method unsupported on older core",
    );
  });
});
