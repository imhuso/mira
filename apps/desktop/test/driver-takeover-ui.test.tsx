// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AutopilotDriverStatus } from "../src/components/autopilot/AutopilotDriverStatus.tsx";
import { DriverTakeoverSection } from "../src/components/settings/DriverTakeoverSection.tsx";
import { SecretaryDriverModelRow } from "../src/components/settings/SecretaryDriverModelRow.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import type { AutopilotStatusView } from "../src/store/autopilot-store.ts";
import { useSecretaryStore } from "../src/store/secretary-store.ts";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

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

beforeEach(() => {
  // The local desktop shell: writes are not gated by a remote scope.
  Object.assign(window, { miraShell: { kind: "electron", invoke: async () => undefined, listen: () => () => {} } });
  useSessionStore.setState({ connectionState: "connected" });
  vi.spyOn(getCoreClient(), "subscribe").mockReturnValue(() => {});
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, "miraShell");
  vi.restoreAllMocks();
  useSessionStore.setState(initialSession, true);
  useSecretaryStore.setState(initialSecretary, true);
});

describe("takeover settings", () => {
  async function open(enabled: boolean) {
    vi.spyOn(getCoreClient(), "query").mockImplementation((async (q: {
      params: { key: string };
    }) => ({ value: q.params.key.endsWith(".enabled") ? enabled : 10 })) as never);
    const dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({} as never);
    render(<DriverTakeoverSection />);
    const minutes = screen.getByRole<HTMLInputElement>("spinbutton");
    await waitFor(() => expect(minutes.value).toBe("10"));
    return { dispatch, minutes };
  }

  it("saves the switch and the minutes", async () => {
    const { dispatch, minutes } = await open(true);
    fireEvent.change(minutes, { target: { value: "25" } });
    fireEvent.blur(minutes);
    fireEvent.click(screen.getByRole("switch"));
    expect(dispatch.mock.calls.map(([call]) => call)).toEqual([
      {
        name: "config.set",
        payload: { key: "autopilot.driverTakeover.timeoutMinutes", value: 25, scope: "global" },
      },
      {
        name: "config.set",
        payload: { key: "autopilot.driverTakeover.enabled", value: false, scope: "global" },
      },
    ]);
    await waitFor(() => expect(minutes.disabled).toBe(true));
  });

  it.each(["0", "-3", "1.5", ""])("does not save %j minutes", async (value) => {
    const { dispatch, minutes } = await open(true);
    fireEvent.change(minutes, { target: { value } });
    fireEvent.blur(minutes);
    expect(dispatch).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toBe(
      i18n.t("automation.driverTakeover.invalidMinutes"),
    );
  });

  it("locks the minutes while takeover is off", async () => {
    const { minutes } = await open(false);
    expect(minutes.disabled).toBe(true);
  });
});

describe("secretary driving model", () => {
  it("clears a configured model", async () => {
    const config = { driverModel: "openai/gpt-5:high" };
    useSecretaryStore.setState({
      board: { config } as never,
      fetchBoard: async () => null,
    });
    const dispatch = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockResolvedValue({ driverModel: "" } as never);
    render(
      <TooltipProvider>
        <SecretaryDriverModelRow />
      </TooltipProvider>,
    );
    const clear = screen.getByRole<HTMLButtonElement>("button", {
      name: i18n.t("models.driverModelClear"),
    });
    fireEvent.click(clear);
    expect(dispatch).toHaveBeenCalledWith({
      name: "secretary.set",
      payload: { driverModel: "" },
    });
    await waitFor(() => expect(clear.disabled).toBe(true));
  });
});

describe("driver status", () => {
  const external = {
    enabled: true,
    driver: { id: "external", label: "Claude Code" },
    driverLastActivityAt: Date.now() - 5 * 60_000,
  } as unknown as AutopilotStatusView;

  it("shows activity and says takeover needs the secretary plugin", () => {
    useSecretaryStore.setState({ enabled: false });
    render(<AutopilotDriverStatus status={external} />);
    const text = screen.getByTestId("autopilot-driver-status").textContent;
    expect(text).toContain("External driver last active");
    expect(text).toContain(i18n.t("autopilot.driverStatus.needsSecretary"));
  });

  it("shows only the latest takeover", () => {
    useSecretaryStore.setState({ enabled: true });
    const takeover = { at: Date.now(), idleMs: 12 * 60_000, pendingCount: 3 };
    render(
      <AutopilotDriverStatus
        status={
          {
            ...external,
            driver: { id: "secretary", label: "Secretary" },
            driverTakeovers: [
              { ...takeover, fromDriverLabel: "Old driver" },
              { ...takeover, fromDriverLabel: "Claude Code" },
            ],
          } as unknown as AutopilotStatusView
        }
      />,
    );
    const text = screen.getByTestId("autopilot-driver-status").textContent;
    expect(text).toContain("Claude Code did not respond for over 12 min, 3 waiting.");
    expect(text).not.toContain("Old driver");
    expect(text).not.toContain("last active");
  });
});
