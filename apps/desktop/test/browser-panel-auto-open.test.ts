// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBrowserPanelAutoOpen } from "../src/lib/browser-panel-auto-open.ts";
import type { LayoutMode } from "../src/lib/layout-mode.ts";

const { sessions, browser } = vi.hoisted(() => ({
  sessions: { approvalsBySession: {} as Record<string, unknown[]> },
  browser: {
    tabs: [] as unknown[],
    autoFocusRequestNonce: 0,
    requestOpenBrowserInspector: vi.fn(),
  },
}));
vi.mock("../src/store/session-store.ts", () => ({
  useSessionStore: (select: (s: typeof sessions) => unknown) => select(sessions),
}));
vi.mock("../src/store/browser-store.ts", () => ({
  useBrowserStore: Object.assign((select: (s: typeof browser) => unknown) => select(browser), {
    getState: () => browser,
  }),
}));

const siteApproval = (id: string) => ({
  id,
  status: "pending",
  detail: { tool: "browser", approvalGrant: "site", origins: ["https://example.com:443"] },
});

/** The panel state the app keeps, driven by the hook's open requests and by the user. */
function mount(sessionId: string, layoutMode: LayoutMode = "wide") {
  return renderHook(
    (props: { sessionId: string; layoutMode: LayoutMode }) => {
      const [open, setOpen] = useState(false);
      useBrowserPanelAutoOpen({
        activeSessionId: props.sessionId,
        layoutMode: props.layoutMode,
        panelOpen: open,
      });
      return { open, setOpen };
    },
    { initialProps: { sessionId, layoutMode } },
  );
}

/** What the store does when the agent opens a tab. */
function openAgentTab() {
  browser.tabs = [{ id: "t1", controlState: "agent", rootSessionId: "a" }];
  browser.autoFocusRequestNonce++;
}

beforeEach(() => {
  sessions.approvalsBySession = {};
  browser.tabs = [];
  browser.requestOpenBrowserInspector.mockReset();
});
afterEach(cleanup);

describe("browser panel auto-open", () => {
  it("opens while the session waits for a site approval", () => {
    const view = mount("a");
    expect(browser.requestOpenBrowserInspector).not.toHaveBeenCalled();
    sessions.approvalsBySession = { a: [siteApproval("r1")] };
    view.rerender({ sessionId: "a", layoutMode: "wide" });
    view.rerender({ sessionId: "a", layoutMode: "wide" });
    expect(browser.requestOpenBrowserInspector).toHaveBeenCalledOnce();
  });

  it.each(["medium", "compact"] as const)(
    "leaves a %s window alone for a new agent tab and a pending approval, also after widening",
    (layoutMode) => {
      const view = mount("a", layoutMode);
      openAgentTab();
      sessions.approvalsBySession = { a: [siteApproval("r1")] };
      view.rerender({ sessionId: "a", layoutMode });
      expect(browser.requestOpenBrowserInspector).not.toHaveBeenCalled();

      sessions.approvalsBySession = {};
      view.rerender({ sessionId: "a", layoutMode });
      view.rerender({ sessionId: "a", layoutMode: "wide" });
      expect(browser.requestOpenBrowserInspector).not.toHaveBeenCalled();
    },
  );

  it("opens a wide window for a new agent tab", () => {
    const view = mount("a");
    openAgentTab();
    view.rerender({ sessionId: "a", layoutMode: "wide" });
    expect(browser.requestOpenBrowserInspector).toHaveBeenCalledExactlyOnceWith("t1");
  });

  it("opens on switching back to an active tab, until the user closes the panel there", () => {
    browser.tabs = [{ id: "t1", controlState: "agent", rootSessionId: "a" }];
    const view = mount("b");
    view.rerender({ sessionId: "a", layoutMode: "wide" });
    expect(browser.requestOpenBrowserInspector).toHaveBeenCalledExactlyOnceWith("t1");

    act(() => view.result.current.setOpen(true));
    act(() => view.result.current.setOpen(false));
    view.rerender({ sessionId: "b", layoutMode: "wide" });
    view.rerender({ sessionId: "a", layoutMode: "wide" });
    expect(browser.requestOpenBrowserInspector).toHaveBeenCalledOnce();
  });
});
