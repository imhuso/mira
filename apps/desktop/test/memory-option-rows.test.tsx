// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemorySettingsTab } from "../src/components/MemorySettingsTab.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { i18n } from "../src/i18n/index.ts";
import type { MemoryStatusView } from "../src/lib/memory-client.ts";
import * as sessionStore from "../src/store/session-store.ts";

const initialSession = sessionStore.useSessionStore.getState();

afterEach(async () => {
  cleanup();
  sessionStore.useSessionStore.setState(initialSession, true);
  vi.restoreAllMocks();
  await i18n.changeLanguage("en");
});

const config = {
  provider: "acme",
  inject: true,
  scoping: "per-project",
  retainEveryNTurns: 5,
  recallTimeoutMs: 1000,
  injectMaxChars: 1000,
} as const;

const status: MemoryStatusView = {
  cwd: "/repo",
  scope: { kind: "project", key: "repo" },
  bankName: null,
  available: true,
  lastError: null,
  activeProviderId: "acme",
  activeProvider: null,
  config,
  sources: {
    provider: "global",
    inject: "global",
    scoping: "global",
    retainEveryNTurns: "global",
    recallTimeoutMs: "default",
    injectMaxChars: "default",
  },
  overrides: { project: {}, local: { acme: { endpoint: "https://a.example" } } },
  providers: [],
  providerOptions: [
    {
      key: "endpoint",
      type: "url",
      label: { zh: "艾克米地址", en: "Acme endpoint" },
      value: "https://a.example",
      source: "local",
    },
  ],
  mentalModels: [],
};

async function setup() {
  await i18n.changeLanguage("en");
  const dispatched: unknown[] = [];
  vi.spyOn(sessionStore, "getCoreClient").mockReturnValue({
    query: async () => status,
    dispatch: async (command: { payload: unknown }) => {
      dispatched.push(command.payload);
      return status;
    },
  } as never);
  sessionStore.useSessionStore.setState({ connectionState: "connected" });
  render(
    <TooltipProvider>
      <MemorySettingsTab mode="project" projectPath="/repo" />
    </TooltipProvider>,
  );
  const input = await screen.findByRole<HTMLInputElement>("textbox", { name: "Acme endpoint" });
  const row = input.closest<HTMLElement>("[data-setting-id='memory.option.endpoint']")!;
  const save = Array.from(row.querySelectorAll("button")).at(-1)!;
  return { dispatched, input, save };
}

describe("memory provider option rows", () => {
  it("rejects non-http URLs and saves a valid draft under <providerId>.<key>", async () => {
    const { dispatched, input, save } = await setup();
    expect(input.value).toBe("https://a.example");
    expect(save.disabled).toBe(true);

    fireEvent.change(input, { target: { value: "ftp://b.example" } });
    expect(save.disabled).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(dispatched).toEqual([]);

    fireEvent.change(input, { target: { value: " https://b.example " } });
    await act(async () => fireEvent.click(save));
    expect(dispatched).toEqual([
      { key: "acme.endpoint", value: "https://b.example", scope: "local", cwd: "/repo" },
    ]);
  });

  it("resets the overriding layer of an option", async () => {
    const { dispatched } = await setup();
    const reset = screen
      .getAllByRole<HTMLButtonElement>("button", { name: i18n.t("projectSettings.resetToGlobal") })
      .filter((button) => !button.disabled);
    expect(reset).toHaveLength(1);
    await act(async () => fireEvent.click(reset[0]!));
    expect(dispatched).toEqual([
      { key: "acme.endpoint", value: null, scope: "local", cwd: "/repo" },
    ]);
  });
});
