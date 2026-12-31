// @vitest-environment jsdom
import type { BrowserProfileView, BrowserTabView } from "@mira/ui-api";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type * as ReactI18next from "react-i18next";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdaptivePanel } from "../src/components/ui/adaptive-panel.tsx";
import { BrowserAgentActivity } from "../src/components/browser/BrowserAgentActivity.tsx";
import { BrowserInspectorView } from "../src/components/browser/BrowserInspectorView.tsx";
import { useBrowserStore } from "../src/store/browser-store.ts";

const session = {
  cwd: "/tmp",
  connectionState: "disconnected",
  deniedCommands: {},
  registeredCommands: {},
  sessions: [],
};
const dispatch = vi.hoisted(() =>
  vi.fn((_command: { readonly name: string }) => new Promise(() => {})),
);
vi.mock("../src/store/session-store.ts", () => ({
  useSessionStore: Object.assign((selector: (s: typeof session) => unknown) => selector(session), {
    getState: () => session,
    subscribe: () => () => {},
  }),
  getCoreClient: () => ({
    dispatch,
    getBrowserStreamEndpoint: () => null,
  }),
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

const openUrl = vi.fn(async () => ({}) as BrowserTabView);
const takeoverTab = vi.fn(async () => ({}) as BrowserTabView);

function renderPanel(
  controlState: BrowserTabView["controlState"],
  wrap: (view: ReactNode) => ReactNode = (view) => view,
) {
  const tab = {
    id: "t",
    url: "https://example.com/",
    title: "Example",
    loading: false,
    controlState,
    ownerSessionId: "s",
    profileId: "p",
    profileName: "default",
    contextKind: "persistent",
    viewport: { width: 1280, height: 800 },
  } as unknown as BrowserTabView;
  useBrowserStore.setState({
    tabs: [tab],
    selectedTabId: "t",
    refreshAll: async () => {},
    openUrl,
    takeoverTab,
  });
  render(wrap(<BrowserInspectorView visible />));
  return {
    proxy: screen.getByLabelText("browser.inputProxyAria"),
    address: screen.getByLabelText("browser.addressBar") as HTMLInputElement,
  };
}

function submitAddress(address: HTMLInputElement, value: string) {
  fireEvent.focus(address);
  fireEvent.change(address, { target: { value } });
  fireEvent.submit(address.closest("form")!);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  openUrl.mockClear();
  takeoverTab.mockClear();
  useBrowserStore.setState({ tabs: [], selectedTabId: null, cursorsByTab: {} });
});

describe("browser panel keyboard", () => {
  it("keeps the drawer open when Esc belongs to the page view", () => {
    const width = window.innerWidth;
    window.innerWidth = 840;
    try {
      const onOpenChange = vi.fn();
      const { proxy, address } = renderPanel("manual", (view) => (
        <AdaptivePanel open onOpenChange={onOpenChange} ariaLabel="panel">
          {view}
        </AdaptivePanel>
      ));
      proxy.focus();
      fireEvent.keyDown(proxy, { key: "Escape" });
      fireEvent.keyDown(proxy, { key: "Escape", shiftKey: true });
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(proxy);
      expect(document.activeElement).not.toBe(document.body);
      fireEvent.keyDown(address, { key: "Escape" });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      window.innerWidth = width;
    }
  });

  it("lets Tab move focus while the agent drives, and sends it to the page otherwise", () => {
    expect(fireEvent.keyDown(renderPanel("agent").proxy, { key: "Tab" })).toBe(true);
    cleanup();
    expect(fireEvent.keyDown(renderPanel("manual").proxy, { key: "Tab" })).toBe(false);
  });

  it("reaches the address bar with Meta+L from the surrounding panel's headers, but not from outside it", () => {
    const { address } = renderPanel("manual", (view) => (
      <>
        <button type="button">outside</button>
        <aside data-inspector-panel="true">
          <button type="button">header</button>
          {view}
        </aside>
      </>
    ));
    const outside = screen.getByText("outside");
    outside.focus();
    expect(fireEvent.keyDown(outside, { key: "l", metaKey: true })).toBe(true);
    expect(document.activeElement).toBe(outside);
    const header = screen.getByText("header");
    header.focus();
    expect(fireEvent.keyDown(header, { key: "l", metaKey: true })).toBe(false);
    expect(document.activeElement).toBe(address);
  });

  it("leaves the page with Shift+Escape and reaches the address bar with Meta+L", () => {
    const { proxy, address } = renderPanel("manual");
    proxy.focus();
    fireEvent.keyDown(proxy, { key: "Escape", shiftKey: true });
    expect(document.activeElement?.textContent).toBe("browser.handBack");
    proxy.focus();
    fireEvent.keyDown(proxy, { key: "l", metaKey: true });
    expect(document.activeElement).toBe(address);
  });

  it("lands on the isolation status after Shift+Escape, past the page input", () => {
    const { proxy } = renderPanel("manual");
    act(() => {
      useBrowserStore.setState((s) => ({
        tabs: s.tabs.map((tab) => ({
          ...tab,
          ownerSessionId: undefined,
          isolatedFromProfile: "default",
        })),
      }));
    });
    proxy.focus();
    fireEvent.keyDown(proxy, { key: "Escape", shiftKey: true });
    expect(document.activeElement?.getAttribute("role")).toBe("status");
  });

  it("offers to take over when an address is entered while the agent drives", async () => {
    const { address } = renderPanel("agent");
    submitAddress(address, "example.org");
    expect(openUrl).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByText("browser.takeoverAndOpen"));
    });
    expect(takeoverTab).toHaveBeenCalledWith("t");
    expect(openUrl).toHaveBeenCalledWith(expect.objectContaining({ url: "https://example.org" }));
  });

  it("refuses a local file address without opening or searching it", () => {
    const { address } = renderPanel("manual");
    submitAddress(address, "file:///Users/me/secret.txt");
    expect(screen.getByRole("alert").textContent).toBe("browser.unsupportedAddress");
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("does not offer a profile the agent is using for a new tab", () => {
    useBrowserStore.setState({
      profiles: [
        { id: "a", name: "busy", lease: { holderKind: "agent" } },
        { id: "b", name: "free" },
      ] as unknown as BrowserProfileView[],
    });
    renderPanel("manual");
    fireEvent.keyDown(screen.getByRole("button", { name: "browser.newTab" }), { key: "Enter" });
    const item = (name: RegExp) => screen.getByRole("menuitem", { name });
    expect(item(/busy/).getAttribute("aria-disabled")).toBe("true");
    expect(item(/busy/).textContent).toContain("browser.agentUsing");
    expect(item(/free/).getAttribute("aria-disabled")).toBeNull();
    useBrowserStore.setState({ profiles: [] });
  });
});

describe("agent activity", () => {
  const activity = (controlState: BrowserTabView["controlState"], live = true) => (
    <BrowserAgentActivity
      tabId="t"
      controlState={controlState}
      live={live}
      place={{ left: 0, top: 0, width: 400, height: 300, scale: 1, devW: 400, devH: 300 }}
      native={false}
      overlayContainer={null}
    />
  );
  const step = () =>
    useBrowserStore.getState().applyCursorEvent({
      tabId: "t",
      kind: "fill",
      x: 20,
      y: 20,
      timestamp: Date.now(),
    });

  it.each([
    ["manual", true],
    ["idle", true],
    ["paused_auth", true],
    ["agent", false],
  ] as const)("shows nothing when %s and live is %s", (controlState, live) => {
    step();
    const { container } = render(activity(controlState, live));
    expect(container.innerHTML).toBe("");
  });

  it("shows thinking between steps until the next one replaces it", () => {
    vi.useFakeTimers();
    step();
    const { container } = render(activity("agent"));
    expect(container.querySelector(".mira-browser-aura")).not.toBeNull();
    expect(container.textContent).toBe("browser.step.fill");
    act(() => vi.advanceTimersByTime(2000));
    expect(container.querySelector(".mira-browser-aura")).toBeNull();
    expect(container.textContent).toBe("browser.thinking");
    act(() => step());
    expect(container.textContent).toBe("browser.step.fill");
  });

  it("forgets positions measured before the page was resized, until the next step", () => {
    const sized = (devW: number, devH: number) => (
      <BrowserAgentActivity
        tabId="t"
        controlState="agent"
        live
        place={{ left: 0, top: 0, width: 400, height: 300, scale: 400 / devW, devW, devH }}
        native={false}
        overlayContainer={null}
      />
    );
    const click = (x: number, y: number) =>
      useBrowserStore.getState().applyCursorEvent({
        tabId: "t",
        kind: "click",
        x,
        y,
        box: { x: x - 10, y: y - 10, width: 20, height: 20 },
        timestamp: Date.now(),
      });
    const marks = ".mira-browser-halo, .mira-browser-spotlight, .mira-browser-ripple";
    click(1260, 780);
    const view = render(sized(1280, 960));
    expect(view.container.querySelector(marks)).not.toBeNull();
    view.rerender(sized(400, 300));
    expect(view.container.querySelector(marks)).toBeNull();
    act(() => click(380, 280));
    expect(view.container.querySelector(marks)).not.toBeNull();
  });

  it("goes still when no next step arrives, without replaying on remount", () => {
    vi.useFakeTimers();
    step();
    const first = render(activity("agent"));
    act(() => vi.advanceTimersByTime(2000));
    expect(first.container.querySelector(".mira-browser-thinking")).not.toBeNull();
    act(() => vi.advanceTimersByTime(30_000));
    expect(first.container.querySelector(".mira-browser-thinking")).toBeNull();
    expect(first.container.textContent).toBe("browser.thinking");
    first.unmount();
    const { container } = render(activity("agent"));
    expect(container.textContent).toBe("browser.thinking");
    expect(container.querySelector(".mira-browser-thinking, .mira-browser-aura")).toBeNull();
  });

  it.each([
    ["manual", true],
    ["idle", true],
    ["paused_auth", true],
    ["agent", false],
  ] as const)("drops thinking at once when %s and live is %s", (controlState, live) => {
    vi.useFakeTimers();
    step();
    const view = render(activity("agent"));
    act(() => vi.advanceTimersByTime(2000));
    expect(view.container.textContent).toBe("browser.thinking");
    view.rerender(activity(controlState, live));
    expect(view.container.innerHTML).toBe("");
  });
});

describe("browser panel address bar", () => {
  const other = { id: "u", url: "https://other.example/", controlState: "manual" };
  const setTabs = (update: (tabs: BrowserTabView[]) => BrowserTabView[]) =>
    act(() => useBrowserStore.setState((s) => ({ tabs: update([...s.tabs]) })));

  it("empties when the last tab closes", () => {
    const { address } = renderPanel("manual");
    expect(address.value).toBe("https://example.com/");
    setTabs(() => []);
    expect(address.value).toBe("");
  });

  it("empties when the last tab closes while focused", () => {
    const { address } = renderPanel("manual");
    fireEvent.focus(address);
    setTabs(() => []);
    expect(address.value).toBe("");
  });

  it("shows the new tab's address when tabs switch while focused", () => {
    const { address } = renderPanel("manual");
    setTabs((tabs) => [...tabs, { ...tabs[0]!, ...other } as BrowserTabView]);
    fireEvent.focus(address);
    act(() => useBrowserStore.setState({ selectedTabId: "u" }));
    expect(address.value).toBe("https://other.example/");
  });

  it("keeps what is being typed when the same page updates", () => {
    const { address } = renderPanel("manual");
    fireEvent.focus(address);
    fireEvent.change(address, { target: { value: "typing" } });
    setTabs(([tab]) => [{ ...tab!, url: "https://example.com/next", title: "Next" }]);
    expect(address.value).toBe("typing");
  });

  it("keeps what is typed with no tabs when the list refreshes", () => {
    const { address } = renderPanel("manual");
    setTabs(() => []);
    fireEvent.focus(address);
    fireEvent.change(address, { target: { value: "typing" } });
    setTabs(() => []);
    fireEvent.blur(address);
    expect(address.value).toBe("typing");
  });
});

describe("browser panel page size", () => {
  it("sends the panel size again after the panel was hidden", async () => {
    vi.useFakeTimers();
    session.connectionState = "connected";
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 420, height: 600 } as DOMRect);
    try {
      renderPanel("manual");
      cleanup();
      dispatch.mockClear();
      const view = render(<BrowserInspectorView visible />);
      const sizesSent = () =>
        dispatch.mock.calls.filter(([command]) => command.name === "browser.viewport").length;
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(sizesSent()).toBe(1);

      view.rerender(<BrowserInspectorView visible={false} />);
      view.rerender(<BrowserInspectorView visible />);
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(sizesSent()).toBe(2);
    } finally {
      rect.mockRestore();
      session.connectionState = "disconnected";
    }
  });
});
