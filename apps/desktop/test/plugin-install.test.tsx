// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { PluginsSettingsTab } from "../src/components/PluginsSettingsTab.tsx";
import { type CoreWsClient, RpcError } from "../src/lib/core-client.ts";
import { formatUserError } from "../src/lib/humanize-error.ts";
import * as sessionStore from "../src/store/session-store.ts";
import { toast } from "../src/store/toast-store.ts";

const plugin = (id: string, builtin: boolean) => ({
  id,
  name: id,
  builtin,
  enabled: true,
  essential: false,
  state: "active",
  ...(builtin
    ? {}
    : {
        origin: {
          source: "git",
          dir: `/plugins/.sources/x/${id}`,
          repository: "https://github.com/acme/plugins",
          managed: true,
        },
      }),
});

let list = [plugin("core-thing", true), plugin("my-plugin", false)];
const dispatch = vi.fn();
const query = vi.fn(async ({ name }: { name: string }) =>
  name === "plugin.list" ? list : name === "plugin.settings.get" ? { values: {} } : [],
);

beforeEach(async () => {
  await i18n.changeLanguage("en");
  list = [plugin("core-thing", true), plugin("my-plugin", false)];
  dispatch.mockReset().mockResolvedValue({ id: "new-plugin", errors: [] });
  vi.spyOn(sessionStore, "getCoreClient").mockReturnValue({
    query,
    dispatch,
  } as unknown as CoreWsClient);
  sessionStore.useSessionStore.setState({
    connectionState: "connected",
    plugins: [],
    deniedCommands: {},
    refreshModels: async () => {},
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openDialog() {
  render(<PluginsSettingsTab />);
  await screen.findAllByText("my-plugin");
  fireEvent.click(screen.getByRole("button", { name: "Install plugin" }));
  return screen.findByRole("textbox", { name: "Plugin source" });
}

async function openDetail(id: string) {
  render(<PluginsSettingsTab />);
  const [title] = await screen.findAllByText(id);
  fireEvent.click(title!);
  await screen.findByRole("button", { name: "All plugins" });
}

describe("online plugin install", () => {
  it("installs from an address and enables it by default", async () => {
    const input = await openDialog();
    fireEvent.change(input, { target: { value: " owner/repo/thing " } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Install" }));
    });
    expect(dispatch).toHaveBeenCalledWith({
      name: "plugin.add",
      payload: { source: "owner/repo/thing", enable: true },
    });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Plugin source" })).toBeNull());
  });

  it("one-click installs an official plugin and leaves it disabled when chosen", async () => {
    list = [...list, plugin("weixin", false)];
    await openDialog();
    await screen.findByRole("button", { name: "WeChat is installed" });
    fireEvent.click(screen.getByRole("switch", { name: "Enable right after installing" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Install Telegram" }));
    });
    expect(dispatch).toHaveBeenCalledWith({
      name: "plugin.add",
      payload: { source: "imhuso/mira-plugins/telegram", enable: false },
    });
  });

  it("shows a readable error and keeps the address", async () => {
    dispatch.mockRejectedValue(
      new RpcError("git clone failed: fatal: repository not found", -32602, {
        code: "PLUGIN_GIT_FAILED",
      }),
    );
    const input = await openDialog();
    fireEvent.change(input, { target: { value: "owner/repo" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Install" }));
    });
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The plugin could not be downloaded",
    );
    expect((input as HTMLInputElement).value).toBe("owner/repo");
  });

  it.each([
    ["PLUGIN_SOURCE_NOT_FOUND", "Directory not found: /x", {}, "source was not found"],
    ["PLUGIN_ENTRY_NOT_FOUND", "Choose one", { available: ["a", "b"] }, "a, b"],
    ["PLUGIN_ENTRY_NOT_FOUND", "No plugin entry file", { available: [] }, "has been built"],
    ["PLUGIN_ALREADY_INSTALLED", "already installed", {}, "already installed"],
    ["PLUGIN_LOAD_FAILED", "Unexpected token", {}, "could not be loaded"],
    ["PLUGIN_GIT_FAILED", "git clone failed: Connection timed out", {}, "could not be downloaded"],
    ["PLUGIN_GIT_FAILED", "git clone failed: spawn git ENOENT", {}, "Git is not installed"],
  ])("explains %s (%s)", (code, message, data, expected) => {
    const error = new RpcError(message, -32602, { code, ...data });
    expect(formatUserError(error, i18n.t)).toContain(expected);
  });

  it.each([
    ["PLUGIN_SOURCE_INVALID", "This plugin source is not supported", "Use a GitHub address"],
    ["PLUGIN_ID_INVALID", "The plugin has an invalid ID", "Ask the plugin author to fix it"],
  ])("explains %s with a title and a hint", (code, title, hint) => {
    const text = formatUserError(new RpcError("raw detail", -32602, { code }), i18n.t);
    expect(text).toContain(title);
    expect(text).toContain(hint);
  });

  it.each(["Update", "Remove"])("explains PLUGIN_NOT_INSTALLED when %s fails", async (action) => {
    dispatch.mockRejectedValue(
      new RpcError("raw detail", -32602, { code: "PLUGIN_NOT_INSTALLED" }),
    );
    const onError = vi.spyOn(toast, "error");
    await openDetail("my-plugin");
    fireEvent.click(await screen.findByRole("button", { name: action }));
    if (action === "Remove") {
      fireEvent.click(screen.getByRole("button", { name: "Remove plugin" }));
    }
    await waitFor(() => expect(onError).toHaveBeenCalled());
    const text = onError.mock.calls[0]![0];
    expect(text).toContain("This plugin was not installed by Mira");
    expect(text).toContain("Manage its folder yourself");
  });

  it("updates an external plugin", async () => {
    await openDetail("my-plugin");
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Update" }));
    });
    expect(dispatch).toHaveBeenCalledWith({ name: "plugin.update", payload: { id: "my-plugin" } });
  });

  it("removes only after confirmation", async () => {
    await openDetail("my-plugin");
    fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
    expect(screen.getByText(/settings and stored keys are kept/)).toBeTruthy();
    expect(dispatch).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove plugin" }));
    });
    expect(dispatch).toHaveBeenCalledWith({ name: "plugin.remove", payload: { id: "my-plugin" } });
  });

  it("offers no update or remove for built-in plugins", async () => {
    await openDetail("core-thing");
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("keeps unsaved text in other fields, saves with Enter and never shows a stored secret", async () => {
    query.mockImplementation((async ({ name }: { name: string }) =>
      name === "plugin.list"
        ? list
        : name === "plugin.settings.get"
          ? {
              id: "my-plugin",
              values: { url: "old", note: "", token: { configured: true } },
              schema: {
                properties: {
                  url: { type: "string" },
                  note: { type: "string" },
                  token: { type: "string" },
                },
              },
            }
          : []) as never);
    await openDetail("my-plugin");
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    const url = (await screen.findByRole("textbox", { name: "url" })) as HTMLInputElement;
    const note = screen.getByRole("textbox", { name: "note" }) as HTMLInputElement;
    const token = screen.getByLabelText("token") as HTMLInputElement;
    expect(token.type).toBe("password");
    expect(token.value).toBe("");
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    fireEvent.change(note, { target: { value: "draft" } });
    fireEvent.change(url, { target: { value: "new" } });
    await act(async () => {
      fireEvent.keyDown(url, { key: "Enter" });
    });
    expect(dispatch).toHaveBeenCalledWith({
      name: "plugin.settings.set",
      payload: { id: "my-plugin", key: "url", value: "new" },
    });
    expect(note.value).toBe("draft");
  });

  it("offers no update or remove for a plugin put into the folder by hand", async () => {
    list = [
      {
        ...plugin("by-hand", false),
        origin: { source: "local", dir: "/Users/me/.mira/plugins/by-hand", repository: "", managed: false },
      },
    ];
    await openDetail("by-hand");
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByText(/delete its folder/)).toBeTruthy();
  });

  it("hides actions the caller may not run", async () => {
    sessionStore.useSessionStore.setState({
      deniedCommands: { "plugin.add": true, "plugin.update": true, "plugin.remove": true },
    });
    await openDetail("my-plugin");
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "All plugins" }));
    expect(screen.queryByRole("button", { name: "Install plugin" })).toBeNull();
  });
});
