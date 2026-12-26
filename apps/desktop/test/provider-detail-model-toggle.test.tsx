// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { ProviderDetail } from "../src/components/models/ProviderDetail.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { useSessionStore } from "../src/store/session-store.ts";
import type { EnrichedModelEntry } from "../src/components/models/model-display.ts";
import type { DesktopProviderView } from "../src/store/session/types.ts";

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count, estimateSize }: { count: number; estimateSize: (index: number) => number }) => {
    const items = Array.from({ length: count }, (_, index) => ({
      index,
      key: index,
      start: 0,
      size: estimateSize(index),
    }));
    return {
      getTotalSize: () => items.reduce((sum, item) => sum + item.size, 0),
      getVirtualItems: () => items,
      measure: () => {},
      scrollToOffset: () => {},
      scrollToIndex: () => {},
    };
  },
}));

const provider: DesktopProviderView = {
  id: "antigravity",
  source: "runtime",
  runtimeId: "agy",
  label: "Antigravity",
  api: "openai-completions",
  baseUrl: "",
  modelCount: 1,
  status: "ok",
  enabled: true,
  sourceLabel: "Runtime",
  ownerPluginId: "",
  readOnly: false,
  stale: false,
  hasApiKey: false,
  accountSignIn: false,
};

const refreshResult = {
  ok: true,
  providerId: "antigravity",
  status: "ok",
  stale: false,
  modelCount: 1,
  modelIdsChanged: false,
} as const;

const defaultModels: EnrichedModelEntry[] = [
  {
    provider: "antigravity",
    id: "gemini-pro-orchestrator",
    ref: "antigravity/gemini-pro-orchestrator",
    name: "Orchestrator (Carbon)",
    source: "runtime",
    available: true,
    providerLabel: "Antigravity",
  },
];

function renderDetail(
  onToggleModelEnabled: (ref: string, enabled: boolean) => Promise<void>,
  shown: DesktopProviderView = provider,
  models: EnrichedModelEntry[] = defaultModels,
) {
  return render(
    <TooltipProvider>
      <ProviderDetail
        provider={shown}
        models={models}
        tiers={[]}
        apiOptions={[]}
        selectedModel={null}
        updating={false}
        toggling={false}
        testing={false}
        refreshing={false}
        removing={false}
        onUpdateProvider={vi.fn(async () => {})}
        onToggleEnabled={vi.fn(async () => {})}
        onToggleModelEnabled={onToggleModelEnabled}
        onRemoveProvider={vi.fn(async () => {})}
        onDetachProvider={vi.fn(async () => {})}
        onAttachProviderKey={vi.fn(async () => {})}
        onTestProvider={vi.fn(async () => ({ ok: true }))}
        onRefreshProvider={vi.fn(async () => refreshResult)}
        onLoginProvider={vi.fn(async () => {})}
        onLogoutProvider={vi.fn(async () => {})}
        onCancelLoginProvider={vi.fn(async () => {})}
        onClearLoginError={vi.fn()}
        onSetTier={vi.fn()}
        onSelectModel={vi.fn()}
        onOpenPlugins={vi.fn()}
      />
    </TooltipProvider>,
  );
}

describe("ProviderDetail model enable/disable toggle", () => {
  beforeEach(() => {
    Element.prototype.scrollTo = vi.fn();
    useSessionStore.setState({
      modelRedirects: [],
      modelEntries: [],
      providers: [],
      modelHealthEntries: [],
    } as never);
  });
  afterEach(() => cleanup());

  it("warns that the API key is lost on restart only when it was not persisted", () => {
    const notice = /重启后需要重新输入|enter it again after a restart/;
    renderDetail(vi.fn(async () => {}), { ...provider, hasApiKey: true });
    expect(screen.queryByText(notice)).toBeNull();
    cleanup();

    renderDetail(vi.fn(async () => {}), {
      ...provider,
      hasApiKey: true,
      apiKeyNotPersisted: true,
    });
    expect(screen.getByText(notice)).toBeTruthy();
  });

  it("starts with several groups collapsed, and expands them on click or search", () => {
    const grouped = ["Alpha", "Beta"].map((group) => ({
      ...defaultModels[0]!,
      id: `model-${group}`,
      ref: `antigravity/model-${group}`,
      name: `Model ${group}`,
      group,
    }));
    const { container } = renderDetail(vi.fn(async () => {}), provider, grouped);
    const header = (group: string) =>
      container.querySelector(`[data-provider-group-header="${group}"]`)!;

    expect(header("Alpha").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Model Alpha")).toBeNull();
    expect(screen.queryByText("Model Beta")).toBeNull();

    fireEvent.click(header("Alpha"));
    expect(screen.getByText("Model Alpha")).toBeTruthy();
    expect(screen.queryByText("Model Beta")).toBeNull();

    fireEvent.change(screen.getByPlaceholderText(/搜索|Search/), {
      target: { value: "model-beta" },
    });
    expect(screen.getByText("Model Beta")).toBeTruthy();
  });

  it("keeps a single group expanded", () => {
    renderDetail(vi.fn(async () => {}), provider, [
      { ...defaultModels[0]!, group: "Alpha" },
    ]);
    expect(screen.getByText("Orchestrator (Carbon)")).toBeTruthy();
  });

  it("disables an enabled model from the row menu (passes enabled=false)", async () => {
    const onToggleModelEnabled = vi.fn(async () => {});
    renderDetail(onToggleModelEnabled);

    const trigger = screen.getByRole("button", { name: /模型操作|Model actions/ });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    const item = await screen.findByText(/禁用模型|Disable model/);
    fireEvent.pointerUp(item);
    fireEvent.click(item);

    expect(onToggleModelEnabled).toHaveBeenCalledWith(
      "antigravity/gemini-pro-orchestrator",
      false,
    );
  });

  it("re-enables a disabled model from the row menu (passes enabled=true)", async () => {
    const onToggleModelEnabled = vi.fn(async () => {});
    renderDetail(onToggleModelEnabled);
    cleanup();

    render(
      <TooltipProvider>
        <ProviderDetail
          provider={provider}
          models={[
            {
              provider: "antigravity",
              id: "gemini-pro-orchestrator",
              ref: "antigravity/gemini-pro-orchestrator",
              name: "Orchestrator (Carbon)",
              source: "runtime",
              available: false,
              disabled: true,
              providerLabel: "Antigravity",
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
          onUpdateProvider={vi.fn(async () => {})}
          onToggleEnabled={vi.fn(async () => {})}
          onToggleModelEnabled={onToggleModelEnabled}
          onRemoveProvider={vi.fn(async () => {})}
          onDetachProvider={vi.fn(async () => {})}
          onAttachProviderKey={vi.fn(async () => {})}
          onTestProvider={vi.fn(async () => ({ ok: true }))}
          onRefreshProvider={vi.fn(async () => refreshResult)}
          onLoginProvider={vi.fn(async () => {})}
          onLogoutProvider={vi.fn(async () => {})}
          onCancelLoginProvider={vi.fn(async () => {})}
          onClearLoginError={vi.fn()}
          onSetTier={vi.fn()}
          onSelectModel={vi.fn()}
          onOpenPlugins={vi.fn()}
        />
      </TooltipProvider>,
    );

    const trigger = screen.getByRole("button", { name: /模型操作|Model actions/ });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(trigger);
    const item = await screen.findByText(/启用模型|Enable model/);
    fireEvent.pointerUp(item);
    fireEvent.click(item);

    expect(onToggleModelEnabled).toHaveBeenCalledWith(
      "antigravity/gemini-pro-orchestrator",
      true,
    );
  });
});
