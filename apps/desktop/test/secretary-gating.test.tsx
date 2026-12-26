// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { useAppShellSync } from "../src/components/inbox/use-app-shell-sync.ts";
import { Sidebar } from "../src/components/Sidebar.tsx";
import { useLeaveSecretaryView } from "../src/components/use-leave-secretary-view.ts";
import { useSecretaryStore } from "../src/store/secretary-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import { toast } from "../src/store/toast-store.ts";

const initialSession = useSessionStore.getState();
const initialSecretary = useSecretaryStore.getState();

beforeAll(async () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  await i18n.changeLanguage("en");
});

let notices: string[] = [];
let failures: unknown[] = [];

beforeEach(() => {
  notices = [];
  failures = [];
  vi.spyOn(toast, "message").mockImplementation(((message: string) => {
    notices.push(message);
  }) as never);
  vi.spyOn(toast, "error").mockImplementation(((error: unknown) => {
    failures.push(error);
  }) as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", window.location.pathname);
  useSessionStore.setState(initialSession, true);
  useSecretaryStore.setState(initialSecretary, true);
});

describe("secretary entry", () => {
  it.each([
    [null, false],
    [false, false],
    [true, true],
  ] as const)("with status %s is shown: %s", (enabled, shown) => {
    useSecretaryStore.setState({ enabled });
    render(<Sidebar width={260} />);
    expect(screen.queryByText(i18n.t("secretary.title")) !== null).toBe(shown);
  });
});

describe("secretary deep link", () => {
  function follow(answer: Promise<boolean>) {
    const selected: string[] = [];
    let opened = 0;
    useSessionStore.setState({
      connectionState: "connected",
      selectSession: ((id: string) => {
        selected.push(id);
      }) as never,
    });
    useSecretaryStore.setState({
      fetchStatus: () => answer,
      openSecretarySession: async () => {
        opened += 1;
        return "secretary-session";
      },
    });
    window.history.replaceState(null, "", "#/secretary");
    renderHook(() => useAppShellSync());
    return { selected, opens: () => opened };
  }

  it("does nothing while the status is unknown", async () => {
    const link = follow(new Promise<boolean>(() => {}));
    await act(async () => {});
    expect(link.opens()).toBe(0);
    expect(link.selected).toEqual([]);
    expect(notices).toEqual([]);
  });

  it("stays on the ordinary page with a notice when the secretary is off", async () => {
    const link = follow(Promise.resolve(false));
    await act(async () => {});
    expect(link.opens()).toBe(0);
    expect(link.selected).toEqual([]);
    expect(window.location.hash).toBe("");
    expect(notices).toEqual([i18n.t("secretary.unavailable")]);
    expect(failures).toEqual([]);
  });

  it("opens the secretary session when it is on", async () => {
    const link = follow(Promise.resolve(true));
    await act(async () => {});
    expect(link.selected).toEqual(["secretary-session"]);
    expect(notices).toEqual([]);
  });
});

describe("open secretary view", () => {
  it("is left once the secretary is switched off, not while the status is unknown", () => {
    let left = 0;
    useSessionStore.setState({
      startNewThread: (() => {
        left += 1;
      }) as never,
    });
    renderHook(() => useLeaveSecretaryView(true));
    expect(left).toBe(0);
    act(() => useSecretaryStore.setState({ enabled: true }));
    expect(left).toBe(0);
    act(() => useSecretaryStore.setState({ enabled: false }));
    expect(left).toBe(1);
    expect(notices).toEqual([i18n.t("secretary.unavailable")]);
    expect(failures).toEqual([]);
  });
});
