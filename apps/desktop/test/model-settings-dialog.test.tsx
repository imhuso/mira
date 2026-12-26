// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { ProviderDetail } from "../src/components/models/ProviderDetail.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { useSessionStore } from "../src/store/session-store.ts";
import type { DesktopProviderView } from "../src/store/session/types.ts";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 40,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 40, size: 40 })),
    measure: () => {},
    scrollToOffset: () => {},
    scrollToIndex: () => {},
  }),
}));

const manual: DesktopProviderView = {
  id: "relay",
  source: "manual",
  label: "Relay",
  api: "anthropic-messages",
  baseUrl: "https://example.test",
  modelCount: 1,
  status: "ok",
  enabled: true,
  sourceLabel: "manual",
  ownerPluginId: "",
  readOnly: false,
  stale: false,
  hasApiKey: true,
  accountSignIn: false,
};

const updateModel = vi.fn(async () => {});

function renderDetail(provider: DesktopProviderView = manual) {
  const noop = vi.fn(async () => {});
  return render(
    <TooltipProvider>
      <ProviderDetail
        provider={provider}
        models={[
          {
            provider: provider.id,
            id: "claude-x",
            ref: `${provider.id}/claude-x`,
            name: "Claude X",
            source: provider.source,
            available: true,
            providerLabel: provider.label,
            contextWindow: 200000,
            supportsThinking: true,
            reasoningLevels: ["low", "high"],
          },
        ]}
        tiers={[]}
        apiOptions={[]}
        selectedModel={null}
        updating={false}
        toggling={false}
        testing={false}
        refreshing={false}
        removing={false}
        onUpdateProvider={noop}
        onToggleEnabled={noop}
        onToggleModelEnabled={noop}
        onRemoveProvider={noop}
        onDetachProvider={noop}
        onAttachProviderKey={noop}
        onTestProvider={vi.fn(async () => ({ ok: true }))}
        onRefreshProvider={vi.fn(async () => ({
          ok: true,
          providerId: provider.id,
          status: "ok" as const,
          stale: false,
          modelCount: 1,
          modelIdsChanged: false,
        }))}
        onLoginProvider={noop}
        onLogoutProvider={noop}
        onCancelLoginProvider={noop}
        onClearLoginError={vi.fn()}
        onSetTier={vi.fn()}
        onSelectModel={vi.fn()}
        onOpenPlugins={vi.fn()}
      />
    </TooltipProvider>,
  );
}

function openMenu() {
  const trigger = screen.getByRole("button", { name: /模型操作|Model actions/ });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  fireEvent.click(trigger);
}

async function openSettings() {
  openMenu();
  const item = await screen.findByText(/编辑模型设置|Edit model settings/);
  fireEvent.pointerUp(item);
  fireEvent.click(item);
  return screen.findByRole("textbox", { name: /上下文长度|Context window/ });
}

const save = () => fireEvent.click(screen.getByRole("button", { name: /^(保存|Save)$/ }));

describe("manual model settings", () => {
  beforeEach(() => {
    Element.prototype.scrollTo = vi.fn();
    // The desktop shell; without it the UI counts as a remote device.
    Object.assign(window, { miraShell: { kind: "electron", invoke: async () => undefined, listen: () => () => {} } });
    updateModel.mockReset();
    useSessionStore.setState({
      modelRedirects: [],
      modelEntries: [],
      providers: [],
      modelHealthEntries: [],
      updateModel,
    } as never);
  });
  afterEach(() => {
    cleanup();
    Reflect.deleteProperty(window, "miraShell");
  });

  it("sends only the changed field", async () => {
    renderDetail();
    fireEvent.change(await openSettings(), { target: { value: "1000000" } });
    save();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(updateModel.mock.calls).toEqual([[{ ref: "relay/claude-x", contextWindow: 1000000 }]]);
  });

  it("restores automatic values with 0 and an empty list", async () => {
    renderDetail();
    await openSettings();
    fireEvent.click(screen.getByRole("button", { name: /上下文长度恢复自动|Restore automatic context/ }));
    fireEvent.click(screen.getByRole("button", { name: /思考等级恢复自动|Restore automatic thinking/ }));
    save();
    await waitFor(() => expect(updateModel).toHaveBeenCalled());
    expect(updateModel.mock.calls).toEqual([
      [{ ref: "relay/claude-x", contextWindow: 0, reasoningLevels: [] }],
    ]);
  });

  it.each(["0", "-1", "1.5", "abc"])("does not save the context window %s", async (value) => {
    renderDetail();
    const input = await openSettings();
    fireEvent.change(input, { target: { value } });
    fireEvent.submit(input.closest("form")!);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(updateModel).not.toHaveBeenCalled();
  });

  it("keeps the dialog open and reports a failed save", async () => {
    updateModel.mockRejectedValueOnce(new Error("Request timeout"));
    renderDetail();
    fireEvent.change(await openSettings(), { target: { value: "1000" } });
    save();
    await waitFor(() =>
      expect(screen.getAllByRole("alert").some((el) => el.textContent)).toBe(true),
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it.each([
    ["another provider source", { ...manual, source: "plugin" as const }, true],
    ["a remote device", manual, false],
  ])("offers no entry for %s", async (_label, provider, desktop) => {
    if (!desktop) Reflect.deleteProperty(window, "miraShell");
    renderDetail(provider);
    openMenu();
    await screen.findByText(/禁用模型|Disable model/);
    expect(screen.queryByText(/编辑模型设置|Edit model settings/)).toBeNull();
  });
});
