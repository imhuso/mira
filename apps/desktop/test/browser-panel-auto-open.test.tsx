// @vitest-environment jsdom
import type { BrowserTabView } from "@mira/ui-api";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { DecisionDock } from "../src/components/decision/PendingDecisions.tsx";
import { AdaptivePanel } from "../src/components/ui/adaptive-panel.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { useLayoutMode } from "../src/lib/layout-mode.ts";
import { useBrowserPanelAutoOpen } from "../src/lib/use-browser-panel-auto-open.ts";
import { useBrowserStore } from "../src/store/browser-store.ts";
import { type ApprovalItem, useSessionStore } from "../src/store/session-store.ts";

function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  window.matchMedia = ((query: string) => {
    const min = /min-width:\s*([\d.]+)px/.exec(query);
    const max = /max-width:\s*([\d.]+)px/.exec(query);
    const matches =
      Boolean(min || max) && (!min || width >= Number(min[1])) && (!max || width <= Number(max[1]));
    return {
      matches,
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    };
  }) as never;
  window.dispatchEvent(new Event("resize"));
}

const agentTab = (controlState: BrowserTabView["controlState"]) =>
  ({
    id: "tab1",
    url: "https://example.com",
    title: "Example",
    controlState,
    rootSessionId: "s1",
    ownerSessionId: "s1",
  }) as BrowserTabView;

const approval: ApprovalItem = {
  id: "site1",
  sessionId: "s1",
  action: "browser",
  detail: { url: "https://example.com" },
  status: "pending",
  timestamp: 1,
};

function Harness({ withApproval = false }: { readonly withApproval?: boolean }) {
  const [open, setOpen] = useState(false);
  const openInspector = useCallback(() => setOpen(true), []);
  const { hasBrowserAttentionDot } = useBrowserPanelAutoOpen({
    layoutMode: useLayoutMode(),
    activeSessionId: "s1",
    inspectorOpen: open,
    openInspector,
  });
  return (
    <TooltipProvider>
      {withApproval && <DecisionDock decisions={[approval]} />}
      <button type="button" onClick={() => setOpen((v) => !v)}>
        toggle
      </button>
      <output data-testid="state">{`${open ? "open" : "closed"}:${hasBrowserAttentionDot ? "dot" : "none"}`}</output>
      <AdaptivePanel open={open} onOpenChange={setOpen} ariaLabel="panel" docked={null}>
        <div data-testid="browser-panel" />
      </AdaptivePanel>
    </TooltipProvider>
  );
}

const openAgentTab = (controlState: BrowserTabView["controlState"] = "agent") =>
  act(() => useBrowserStore.getState().applyTabsSnapshot([agentTab(controlState)]));
const state = () => screen.getByTestId("state").textContent;

describe("browser panel auto-open", () => {
  beforeEach(() => {
    useBrowserStore.setState({
      tabs: [],
      selectedTabId: null,
      unreadActivityTabIds: [],
      autoFocusRequestNonce: 0,
      explicitOpenRequestNonce: 0,
      hydratedTabsOnce: true,
      inspectorVisible: false,
    });
  });
  afterEach(cleanup);

  it("opens by itself for a new agent tab in the wide layout", async () => {
    setWidth(1440);
    render(<Harness />);
    await openAgentTab();
    expect(state()).toBe("open:none");
  });

  it.each([900, 390])("only shows the dot for a new agent tab at %ipx", async (width) => {
    setWidth(width);
    render(<Harness />);
    await openAgentTab();
    expect(state()).toBe("closed:dot");
    expect(screen.queryByTestId("browser-panel")).toBeNull();
  });

  it.each([1440, 900, 390])("opens on the user's own request at %ipx", async (width) => {
    setWidth(width);
    render(<Harness />);
    await act(async () => useBrowserStore.getState().requestOpenBrowserInspector("tab1"));
    expect(state()).toBe("open:none");
  });

  it.each([900, 390])("toggles by the panel button at %ipx", async (width) => {
    setWidth(width);
    render(<Harness />);
    await openAgentTab();
    fireEvent.click(screen.getByText("toggle"));
    expect(state()).toBe("open:none");
    expect(screen.getByTestId("browser-panel")).toBeTruthy();
  });

  it.each(["agent", "paused_auth"] as const)(
    "leaves a pending site approval uncovered at 900px (%s tab)",
    async (controlState) => {
      setWidth(900);
      const respondApproval = vi.fn(async () => {});
      useSessionStore.setState({ respondApproval });
      render(<Harness withApproval />);
      await openAgentTab(controlState);
      expect(state()).toBe("closed:dot");
      // An open drawer is modal and would hide the approval button from this query.
      fireEvent.click(screen.getByRole("button", { name: /^Approve/ }));
      expect(respondApproval).toHaveBeenCalledWith("s1", "site1", { kind: "allow", scope: "once" });
    },
  );
});
