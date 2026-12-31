// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type * as ReactI18next from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserActivityOverlay } from "../src/components/browser/BrowserActivityOverlay.tsx";
import { BrowserControlBar } from "../src/components/browser/BrowserControlBar.tsx";
import { BrowserLoadError } from "../src/components/browser/BrowserLoadError.tsx";
import { BrowserStartPage } from "../src/components/browser/BrowserStartPage.tsx";

const dispatch = vi.fn(() => new Promise(() => {}));
vi.mock("../src/store/session-store.ts", () => ({ getCoreClient: () => ({ dispatch }) }));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  dispatch.mockClear();
});

describe("browser panel", () => {
  it("explains a failed load and retries it", () => {
    const onRetry = vi.fn();
    render(
      <BrowserLoadError
        url="https://example.com/"
        error={{ code: "ERR_NAME_NOT_RESOLVED", reason: "dns" }}
        retrying={false}
        onRetry={onRetry}
        onOpenRules={() => {}}
      />,
    );
    expect(screen.getByText("https://example.com/")).toBeTruthy();
    expect(screen.getByText("browser.loadError.reason.dns")).toBeTruthy();
    expect(screen.queryByText("browser.loadError.openRules")).toBeNull();
    fireEvent.click(screen.getByText("browser.loadError.retry"));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("checks the environment only once the report is opened", () => {
    render(<BrowserStartPage recentSites={[]} />);
    expect(dispatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each([
    ["agent", ["browser.stopAndTakeover"]],
    ["paused_auth", ["browser.signedInResume", "browser.stopAndTakeover"]],
    ["manual", ["browser.handBack"]],
    ["idle", []],
  ] as const)("offers the actions of the %s state", (controlState, actions) => {
    render(
      <BrowserControlBar
        controlState={controlState}
        canControl
        canHandBack
        profile="default"
        profileKind="Saved"
        host="embedded"
        busy={null}
        onTakeover={() => {}}
        onResume={() => {}}
      />,
    );
    expect(screen.queryAllByRole("button").map((button) => button.textContent)).toEqual(actions);
  });

  it("shows only the profile name but announces its kind", () => {
    const { container } = render(
      <BrowserControlBar
        controlState="manual"
        canControl
        canHandBack
        profile="work"
        profileKind="Saved"
        host="embedded"
        busy={null}
        onTakeover={() => {}}
        onResume={() => {}}
      />,
    );
    expect(screen.getByText("work").textContent).toBe("work");
    expect(container.querySelector(".sr-only")?.textContent).toBe(
      "browser.profileBadgeLabel: work (Saved) · browser.hostDetail.embedded",
    );
  });

  it.each([
    ["work", "browser.isolatedSignedOutStatus", "browser.isolatedSignedOutDetail"],
    ["ephemeral", "browser.isolatedStatus", "browser.isolatedDetail"],
    [undefined, "browser.userInControl", null],
  ])("explains a tab isolated from %s", (isolatedFromProfile, status, detail) => {
    render(
      <BrowserControlBar
        controlState="manual"
        canControl
        canHandBack
        profile="browser.temporaryEnvironment"
        profileKind="Temporary"
        host="embedded"
        isolatedFromProfile={isolatedFromProfile}
        busy={null}
        onTakeover={() => {}}
        onResume={() => {}}
      />,
    );
    expect(screen.getByRole("status").textContent).toBe(`${status}${detail ?? ""}`);
  });

  it.each([
    ["r7", 0],
    [undefined, null],
  ])("lets the keyboard reach the status only when isolated from %s", (isolatedFromProfile, tabIndex) => {
    render(
      <BrowserControlBar
        controlState="manual"
        canControl
        canHandBack
        profile="temporary"
        profileKind="Temporary"
        host="embedded"
        isolatedFromProfile={isolatedFromProfile}
        busy={null}
        onTakeover={() => {}}
        onResume={() => {}}
      />,
    );
    const status = screen.getByRole("status");
    expect(status.getAttribute("tabindex")).toBe(tabIndex === null ? null : String(tabIndex));
  });

  it("animates nothing when reduced motion is requested", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const { container } = render(
      <BrowserActivityOverlay
        width={400}
        height={300}
        scale={1}
        left={0}
        top={0}
        fill={false}
        activeSpotlight={{ x: 10, y: 10, width: 40, height: 20 }}
        effectAlive
        thinking
        activeCursor={{ tabId: "t", kind: "click", x: 20, y: 20, timestamp: 1 }}
        pointer={{ x: 20, y: 20 }}
        label="step"
      />,
    );
    expect(
      container.querySelector(
        ".mira-browser-ripple, .mira-browser-aura-breathe, .mira-browser-target-in, .mira-browser-shape-in, .mira-browser-cursor-press",
      ),
    ).toBeNull();
  });
});
