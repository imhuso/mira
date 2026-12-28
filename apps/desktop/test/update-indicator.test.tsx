// @vitest-environment jsdom
import type { UpdateStatus } from "@mira/ui-api";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { UpdateIndicator } from "../src/components/sidebar/UpdateIndicator.tsx";
import { useSessionStore } from "../src/store/session-store.ts";
import { useSettingsStore } from "../src/store/settings-store.ts";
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
  render(<UpdateIndicator placement="sidebar" />);
};

afterEach(() => {
  cleanup();
  useUpdateStore.setState({ status: null });
  useSessionStore.setState({ deniedCommands: {} });
  useSettingsStore.setState({ settingsOpen: false, locateSettingId: null });
});

describe("UpdateIndicator", () => {
  it.each(["idle", "checking"] as const)("points to the update settings while %s", (phase) => {
    show({ phase });
    const button = screen.getByRole("button");
    expect(button.textContent).toContain("v1.0.1");
    fireEvent.click(button);
    expect(useSettingsStore.getState()).toMatchObject({
      settingsOpen: true,
      locateSettingId: "general.update",
    });
  });

  it("shows the download progress", () => {
    show({ phase: "downloading", progress: { received: 42, total: 100 } });
    expect(screen.getByRole("button").textContent).toContain("42%");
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
