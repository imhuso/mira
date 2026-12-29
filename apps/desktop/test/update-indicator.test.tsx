// @vitest-environment jsdom
import type { UpdateStatus } from "@mira/ui-api";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UpdateIndicator } from "../src/components/sidebar/UpdateIndicator.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { useSessionStore } from "../src/store/session-store.ts";
import { useUpdateStore } from "../src/store/update-store.ts";

const show = (extra: Partial<UpdateStatus>) => {
  useUpdateStore.setState({
    status: {
      supported: true,
      currentVersion: "1.0.0",
      channel: "beta",
      autoCheck: true,
      phase: "idle",
      available: { version: "1.0.1", url: "", downgrade: false },
      ...extra,
    },
  });
  render(
    <TooltipProvider>
      <UpdateIndicator className="" />
    </TooltipProvider>,
  );
};

afterEach(() => {
  cleanup();
  useUpdateStore.setState({ status: null });
  useSessionStore.setState({ deniedCommands: {} });
});

describe("UpdateIndicator", () => {
  it("installs the update in place with one click", () => {
    const installUpdate = vi.fn(async () => {});
    useUpdateStore.setState({ installUpdate });
    show({});
    const button = screen.getByRole("button");
    expect(button.textContent).toContain("v1.0.1");
    fireEvent.click(button);
    expect(installUpdate).toHaveBeenCalledWith({ allowDowngrade: false });
  });

  it.each(["checking", "downloading", "installing", "verifying", "switching"] as const)(
    "cannot start a second update while %s",
    (phase) => {
      show({ phase });
      expect(screen.getByRole<HTMLButtonElement>("button").disabled).toBe(true);
    },
  );

  it("shows the download progress", () => {
    show({ phase: "downloading", progress: { received: 42, total: 100 } });
    expect(screen.getByRole("button").textContent).toContain("42%");
  });

  it("keeps a failed installation visible, but not a failed check", () => {
    show({});
    const normal = screen.getByRole("button").textContent;
    cleanup();
    show({ error: { code: "network", message: "" } });
    expect(screen.getByRole("button").textContent).toBe(normal);
    cleanup();
    show({ error: { code: "self-check-timeout", message: "" } });
    const button = screen.getByRole<HTMLButtonElement>("button");
    expect(button.textContent).not.toBe(normal);
    expect(button.disabled).toBe(false);
  });

  it.each<[string, Partial<UpdateStatus>]>([
    ["the version is current", { available: undefined }],
    ["the channel only has an older version", { available: { version: "0.9.0", url: "", downgrade: true } }],
    ["this install cannot update", { supported: false }],
    ["the update is installed", { phase: "restart-required" }],
  ])("is hidden when %s", (_name, extra) => {
    show(extra);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("is hidden from callers that may not install updates", () => {
    useSessionStore.setState({ deniedCommands: { "update.install": true } });
    show({});
    expect(screen.queryByRole("button")).toBeNull();
  });
});
