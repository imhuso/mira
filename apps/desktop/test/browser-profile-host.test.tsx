// @vitest-environment jsdom
import type { BrowserProfileView } from "@mira/ui-api";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BrowserControlBar } from "../src/components/browser/BrowserControlBar.tsx";
import { BrowserSettingsTab } from "../src/components/settings/BrowserSettingsTab.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import type * as CoreClientModule from "../src/lib/core-client.ts";
import { useBrowserStore } from "../src/store/browser-store.ts";

const shell = vi.hoisted(() => ({ remote: false }));
vi.mock("../src/lib/core-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreClientModule>()),
  isRemoteShell: () => shell.remote,
}));

const profile = (extra: Partial<BrowserProfileView> = {}): BrowserProfileView => ({
  id: "admin",
  name: "admin",
  scope: "global",
  boundOrigins: [],
  createdAt: 0,
  lastUsedAt: 0,
  snapshotCount: 0,
  processRunning: false,
  hostPreference: "auto",
  ...extra,
});

function renderSettings(
  item: BrowserProfileView,
  setProfileHost: (name: string, host: string) => Promise<void> = vi.fn(async () => {}),
) {
  useBrowserStore.setState({
    profiles: [item],
    rules: [],
    snapshotsByProfile: {},
    refreshAll: async () => {},
    setProfileHost,
  });
  render(
    <TooltipProvider>
      <BrowserSettingsTab />
    </TooltipProvider>,
  );
}

const choice = (key: "hostAuto" | "hostExternal") =>
  screen.getByRole("button", { name: i18n.t(`settings.browser.${key}`) });

beforeAll(async () => {
  await ensureLanguageLoaded("en");
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
  shell.remote = false;
});

describe("where a tab runs", () => {
  it.each(["embedded", "external"] as const)("shows and announces an %s tab", (host) => {
    const { container } = render(
      <TooltipProvider>
        <BrowserControlBar
          controlState="manual"
          canControl
          canHandBack={false}
          profile="admin"
          profileKind="Saved"
          host={host}
          busy={null}
          onTakeover={() => {}}
          onResume={() => {}}
        />
      </TooltipProvider>,
    );
    expect(screen.getByText(i18n.t(`browser.host.${host}`))).toBeTruthy();
    expect(container.querySelector(".sr-only")?.textContent).toContain(
      i18n.t(`browser.hostDetail.${host}`),
    );
  });
});

describe("browser choice per profile", () => {
  it("switches the browser and explains a refusal on the card", async () => {
    const setProfileHost = vi.fn(async () => {
      throw new Error(
        'Profile "admin" is currently in use; close its tabs before changing its browser host.',
      );
    });
    renderSettings(profile(), setProfileHost);
    expect(choice("hostAuto").getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(choice("hostExternal"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(i18n.t("humanError.browserProfileInUse"));
    expect(setProfileHost).toHaveBeenCalledWith("admin", "external", undefined);
    await waitFor(() => expect(choice("hostExternal").hasAttribute("disabled")).toBe(false));
  });

  it("is disabled with the reason while the profile is in use", () => {
    renderSettings(profile({ lease: { holderKind: "human", holderId: "h", acquiredAt: 0 } }));
    expect(choice("hostExternal").hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(i18n.t("settings.browser.hostInUse"))).toBeTruthy();
  });

  it("is read only on a remote device", () => {
    shell.remote = true;
    renderSettings(profile({ hostPreference: "external" }));
    expect(
      screen.queryByRole("button", { name: i18n.t("settings.browser.hostExternal") }),
    ).toBeNull();
    expect(screen.getByText(i18n.t("settings.browser.hostLocalOnly"))).toBeTruthy();
  });

  it("asks to sign in again and offers the sign-in action", () => {
    renderSettings(profile({ signInRequired: true }));
    expect(screen.getByRole("status").textContent).toBe(
      i18n.t("settings.browser.signInRequired"),
    );
    expect(
      screen.getByRole("button", { name: i18n.t("settings.browser.signInAgainBtn") }),
    ).toBeTruthy();
  });
});
