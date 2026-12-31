// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BrowserSettingsTab } from "../src/components/settings/BrowserSettingsTab.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import type * as CoreClientModule from "../src/lib/core-client.ts";
import { RpcError } from "../src/lib/core-client.ts";
import { useBrowserStore } from "../src/store/browser-store.ts";
import { useToastStore } from "../src/store/toast-store.ts";

// Sign-in is only offered where the browser runs on this machine.
vi.mock("../src/lib/core-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreClientModule>()),
  isRemoteShell: () => false,
}));

const PROFILES = ["admin", "buyer"].map((name) => ({
  id: name,
  name,
  scope: "project" as const,
  declaredOnly: false,
  boundOrigins: [],
  createdAt: 0,
  lastUsedAt: 0,
  snapshotCount: 0,
  hostPreference: "auto" as const,
}));

beforeAll(async () => {
  await ensureLanguageLoaded("en");
  await i18n.changeLanguage("en");
});

afterEach(cleanup);

describe("browser profile sign-in failure", () => {
  it("explains a full slot list on that profile's card, leaving the button to retry", async () => {
    const loginProfile = vi.fn().mockRejectedValueOnce(
      new RpcError("Maximum concurrent named browser profiles (3) are busy", -32000, {
        code: "BROWSER_PROFILES_BUSY",
        profiles: ["qa_admin_user", "buyer_eu_west"],
      }),
    );
    loginProfile.mockResolvedValue(undefined);
    useBrowserStore.setState({
      profiles: PROFILES,
      rules: [],
      snapshotsByProfile: {},
      refreshAll: async () => {},
      loginProfile,
    });
    render(
      <TooltipProvider>
        <BrowserSettingsTab />
      </TooltipProvider>,
    );
    const signIn = screen.getAllByRole("button", { name: i18n.t("settings.browser.loginBtn") })[1];
    if (!signIn) throw new Error("no sign-in button");

    fireEvent.click(signIn);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("qa_admin_user");
    expect(alert.textContent).toContain("buyer_eu_west");
    const card = alert.parentElement?.parentElement;
    if (!card) throw new Error("alert is outside a card");
    expect(within(card).getByText("buyer")).toBeTruthy();
    expect(within(card).queryByText("admin")).toBeNull();
    expect(useToastStore.getState().items).toEqual([]);
    expect(signIn.hasAttribute("disabled")).toBe(false);

    fireEvent.click(signIn);
    await waitFor(() => expect(loginProfile).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
