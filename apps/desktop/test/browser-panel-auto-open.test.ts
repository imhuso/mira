// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBrowserPanelAutoOpen } from "../src/lib/browser-panel-auto-open.ts";

const { sessions, browser } = vi.hoisted(() => ({
  sessions: { approvalsBySession: {} as Record<string, unknown[]> },
  browser: { tabs: [] as unknown[], requestOpenBrowserInspector: vi.fn() },
}));
vi.mock("../src/store/session-store.ts", () => ({
  useSessionStore: (select: (s: typeof sessions) => unknown) => select(sessions),
}));
vi.mock("../src/store/browser-store.ts", () => ({
  useBrowserStore: { getState: () => browser },
}));

const siteApproval = (id: string) => ({
  id,
  status: "pending",
  detail: { tool: "browser", approvalGrant: "site", origins: ["https://example.com:443"] },
});

/** The panel state the app keeps, driven by the hook's open requests and by the user. */
function mount(sessionId: string, enabled = true) {
  return renderHook(
    (props: { sessionId: string }) => {
      const [open, setOpen] = useState(false);
      useBrowserPanelAutoOpen({ activeSessionId: props.sessionId, enabled, panelOpen: open });
      return { open, setOpen };
    },
    { initialProps: { sessionId } },
  );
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
    view.rerender({ sessionId: "a" });
    view.rerender({ sessionId: "a" });
    expect(browser.requestOpenBrowserInspector).toHaveBeenCalledOnce();
  });

  it("leaves a narrow window alone", () => {
    sessions.approvalsBySession = { a: [siteApproval("r1")] };
    mount("a", false);
    expect(browser.requestOpenBrowserInspector).not.toHaveBeenCalled();
  });

  it("opens on switching back to an active tab, until the user closes the panel there", () => {
    browser.tabs = [{ id: "t1", controlState: "agent", rootSessionId: "a" }];
    const view = mount("b");
    view.rerender({ sessionId: "a" });
    expect(browser.requestOpenBrowserInspector).toHaveBeenCalledExactlyOnceWith("t1");

    act(() => view.result.current.setOpen(true));
    act(() => view.result.current.setOpen(false));
    view.rerender({ sessionId: "b" });
    view.rerender({ sessionId: "a" });
    expect(browser.requestOpenBrowserInspector).toHaveBeenCalledOnce();
  });
});
