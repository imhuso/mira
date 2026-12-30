// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LayeredConfigTab } from "../src/components/settings/LayeredConfigTab.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import type * as SessionStoreModule from "../src/store/session-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";

const core = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));

vi.mock("../src/store/session-store.ts", async (importOriginal) => {
  const original = await importOriginal<typeof SessionStoreModule>();
  return {
    ...original,
    getCoreClient: () => ({
      // Like Core, a section only returns the keys of the namespace asked for.
      query: async ({ params }: { params: { namespace: string } }) => ({
        namespace: params.namespace,
        entries: Object.entries(core.values)
          .filter(([key]) => key.startsWith(`${params.namespace}.`))
          .map(([key, value]) => ({
            key,
            value,
            source: "global",
            defaultValue: value,
            allowedScopes: ["global"],
            roleOverridable: false,
            layers: [{ layer: "global", defined: true, value }],
            diagnostics: [],
          })),
        diagnostics: [],
      }),
      dispatch: async ({ payload }: { payload: { key: string; value: unknown } }) => {
        core.values[payload.key] = payload.value;
      },
      onEvent: () => () => {},
    }),
  };
});

describe("layered config tab", () => {
  beforeAll(async () => {
    await ensureLanguageLoaded("en");
    await i18n.changeLanguage("en");
  });

  beforeEach(() => {
    core.values = { "presence.awayAfterMinutes": 30, "unattended.autoContinueMax": 50 };
    useSessionStore.setState({ connectionState: "connected" } as never);
  });

  afterEach(cleanup);

  it("shows and keeps the away duration, which lives in another namespace", async () => {
    render(
      <TooltipProvider>
        <LayeredConfigTab namespace="unattended" />
      </TooltipProvider>,
    );
    const input = screen.getByRole<HTMLInputElement>("spinbutton", {
      name: i18n.t("settings.layered.unattended.fields.awayAfterMinutes.label"),
    });
    await waitFor(() => expect(input.value).toBe("30"));

    fireEvent.change(input, { target: { value: "45" } });
    fireEvent.blur(input);
    await waitFor(() => expect(core.values["presence.awayAfterMinutes"]).toBe(45));
    await waitFor(() => expect(input.value).toBe("45"));
  });
});
