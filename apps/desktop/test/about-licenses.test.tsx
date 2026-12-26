// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AboutSettingsTab } from "../src/components/settings/AboutSettingsTab.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  fetchMock.mockReset();
});

function openLicenses() {
  render(
    <TooltipProvider>
      <AboutSettingsTab />
    </TooltipProvider>,
  );
  expect(fetchMock).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "View" }));
}

describe("About: open source licenses", () => {
  test("loads the notices only when opened and shows the full text", async () => {
    fetchMock.mockResolvedValue(new Response("NOTICE LINE\nLAST LINE", { headers: { "content-type": "text/plain" } }));
    openLicenses();
    expect(await screen.findByText(/NOTICE LINE\s+LAST LINE/)).toBeTruthy();
  });

  test("reports a build without the file instead of showing the app page", async () => {
    fetchMock.mockResolvedValue(new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
    openLicenses();
    expect((await screen.findByRole("alert")).textContent).toContain("The license file is not part of this build");
    expect(screen.queryByText(/doctype/)).toBeNull();
  });
});
