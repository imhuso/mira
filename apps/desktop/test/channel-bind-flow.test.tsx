// @vitest-environment jsdom
import type { RemoteControlChannelView, RemoteControlPendingBindView } from "@mira/ui-api";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { ChannelBindDialog, startChannelBind } from "../src/components/settings/RemoteBindDialogs.tsx";
import { useRemoteStore } from "../src/store/remote-store.ts";
import * as sessionStore from "../src/store/session-store.ts";

const initialRemote = useRemoteStore.getState();

afterEach(() => {
  cleanup();
  useRemoteStore.setState(initialRemote, true);
  vi.restoreAllMocks();
});

type Flow = RemoteControlChannelView["bindFlow"];

/** Hosts the dialog the way the settings page does: status refresh and bind feed its props. */
function setupDialog(bindFlow: Flow, saveResults: readonly { ok: boolean; message?: string }[]) {
  const dispatched: { name: string; payload: unknown }[] = [];
  const results = [...saveResults];
  vi.spyOn(sessionStore, "getCoreClient").mockReturnValue({
    dispatch: async (command: { name: string; payload: unknown }) => {
      dispatched.push(command);
      return command.name === "acme.key.set" ? results.shift() : undefined;
    },
  } as never);

  const base: RemoteControlChannelView = {
    channelId: "acme-chat",
    pluginId: "acme",
    name: "Acme Chat",
    bindFlow,
    caps: { buttons: true, proactive: true },
    connectionState: "disconnected",
    reauthRequired: false,
    bound: false,
    pushReachable: false,
    setup: { configured: false, label: "Acme Key", saveCommand: "acme.key.set" },
  };
  let channel = base;
  let pendingBind: RemoteControlPendingBindView | undefined;
  const bound: string[] = [];
  const dialog = () => (
    <ChannelBindDialog
      open
      onClose={() => {}}
      channel={channel}
      pendingBind={pendingBind}
      onStartBind={() => startChannelBind(channel)}
    />
  );
  const view = render(dialog());
  useRemoteStore.setState({
    fetchRemoteControl: async () => {
      channel = { ...base, setup: { ...base.setup!, configured: true } };
      view.rerender(dialog());
    },
    bindRemoteControl: async (channelId) => {
      bound.push(channelId);
      const bind: RemoteControlPendingBindView =
        bindFlow === "qr"
          ? { channelId, mode: "qr", qrMatrix: [[true]], expiresAt: Date.now() + 300_000 }
          : { channelId, mode: "code", command: "/bind 4821", expiresAt: Date.now() + 300_000 };
      pendingBind = bind;
      view.rerender(dialog());
      return bind;
    },
  });
  return { dispatched, bound };
}

const keyInput = () => document.querySelector<HTMLInputElement>('input[type="password"]');

async function save(value: string) {
  fireEvent.change(keyInput()!, { target: { value } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: i18n.t("settings.remote.channelSaveAndContinue") }));
  });
}

describe("third-party channel bind dialog", () => {
  it("stays on the credential step and does not bind when the key is rejected", async () => {
    await i18n.changeLanguage("en");
    const { dispatched, bound } = setupDialog("code", [{ ok: false, message: "bad key" }]);
    expect(keyInput()).not.toBeNull();

    await save("  sk-wrong ");

    expect(dispatched.find((c) => c.name === "acme.key.set")?.payload).toEqual({ apiKey: "sk-wrong" });
    expect(screen.getByText("bad key")).toBeTruthy();
    expect(keyInput()).not.toBeNull();
    expect(bound).toEqual([]);
  });

  it.each(["code", "qr"] as const)("continues into the %s bind and drops the key", async (flow) => {
    await i18n.changeLanguage("en");
    const { bound } = setupDialog(flow, [{ ok: true }]);

    await save("sk-good");

    expect(bound).toEqual(["acme-chat"]);
    expect(keyInput()).toBeNull();
    expect(document.body.innerHTML).not.toContain("sk-good");
    if (flow === "code") {
      expect(screen.getByText("/bind 4821")).toBeTruthy();
    } else {
      expect(screen.getByRole("img", { name: /Acme Chat/ })).toBeTruthy();
      expect(screen.queryByText("/bind 4821")).toBeNull();
    }
  });
});
