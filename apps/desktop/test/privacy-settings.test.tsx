// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrivacySettingsTab } from "../src/components/settings/PrivacySettingsTab.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import type * as CoreClientModule from "../src/lib/core-client.ts";
import { classifyError } from "../src/lib/humanize-error.ts";
import type * as SessionStoreModule from "../src/store/session-store.ts";
import { useSessionStore } from "../src/store/session-store.ts";

const MODEL = {
  supported: true,
  enabled: false,
  selected: "astrlink-guard",
  models: [
    { id: "astrlink-guard", name: "AstrLink Guard", size: 76e6, state: "ready", totalBytes: 0, doneBytes: 0, localCopy: false },
    { id: "privacy-filter", name: "OpenAI Privacy Filter", size: 1.6e9, state: "missing", totalBytes: 1.6e9, doneBytes: 0, localCopy: false },
  ],
};

const core = vi.hoisted(() => ({
  remote: false,
  modelEnabled: false,
  queries: [] as string[],
  dispatched: [] as { name: string; payload: unknown }[],
}));

vi.mock("../src/lib/core-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof CoreClientModule>()),
  isRemoteShell: () => core.remote,
}));

const STATUS = {
  enabled: true,
  secrets: true,
  personal: false,
  detectorReady: true,
  kinds: [],
  providers: [],
  terms: 1,
  allow: 0,
};

const REF = "{{API_KEY_ab12cd34}}";
const RECORDS = {
  more: false,
  records: [
    {
      id: 1,
      time: "2026-01-05T10:00:00.000Z",
      provider: "acme",
      model: "m1",
      project: "",
      values: [
        {
          ref: REF,
          kind: "API_KEY",
          action: "mask",
          head: "sk-",
          length: 14,
          count: 2,
          known: true,
          context: `deploy with ${REF}`,
        },
      ],
    },
  ],
};

vi.mock("../src/store/session-store.ts", async (importOriginal) => {
  const original = await importOriginal<typeof SessionStoreModule>();
  return {
    ...original,
    getCoreClient: () => ({
      query: async ({ name, params }: { name: string; params: { list?: string } }) => {
        core.queries.push(name);
        if (name === "privacy.status") return STATUS;
        if (name === "privacy.list") {
          return params.list === "terms" ? [{ id: "t1", length: 6, createdAt: 0 }] : [];
        }
        if (name === "privacy.records") return RECORDS;
        if (name === "privacy.model.status") return { ...MODEL, enabled: core.modelEnabled };
        if (name === "privacy.preview") return { masked: `key ${REF}`, hits: [] };
        if (name === "privacy.record.reveal") return { value: "original-value" };
        return { total: 0, byKind: [], byProvider: [], byProject: [], byDay: [] };
      },
      dispatch: async (command: { name: string; payload: unknown }) => {
        core.dispatched.push(command);
        return command.name.startsWith("privacy.model.") ? MODEL : STATUS;
      },
      onEvent: () => () => {},
    }),
  };
});

const renderPage = () =>
  render(
    <TooltipProvider>
      <PrivacySettingsTab />
    </TooltipProvider>,
  );

describe("privacy settings", () => {
  beforeAll(async () => {
    await ensureLanguageLoaded("en");
    await i18n.changeLanguage("en");
  });

  beforeEach(() => {
    core.remote = false;
    core.modelEnabled = false;
    core.queries.length = 0;
    core.dispatched.length = 0;
    useSessionStore.setState({ connectionState: "connected", deniedCommands: {} } as never);
  });

  afterEach(cleanup);

  it("asks before lowering protection but not before raising it", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("switch", { name: "Keys and passwords" }));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(core.dispatched).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Lower protection" }));
    await waitFor(() =>
      expect(core.dispatched).toEqual([{ name: "privacy.set", payload: { secrets: false } }]),
    );

    fireEvent.click(screen.getByRole("switch", { name: "Personal information" }));
    await waitFor(() => expect(core.dispatched).toHaveLength(2));
    expect(core.dispatched[1]?.payload).toEqual({ personal: true });
  });

  it("does not request list values until asked", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Manage: Custom masked terms" }));
    const show = await screen.findByRole("button", { name: "Show values" });
    expect(core.queries).not.toContain("privacy.list.reveal");
    fireEvent.click(show);
    await waitFor(() => expect(core.queries).toContain("privacy.list.reveal"));
  });

  it("shows a recorded value only on request and confirms before allowing it", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "View: Masking records" }));
    fireEvent.click(await screen.findByRole("button", { name: /API_KEY × 2/ }));
    expect(screen.getByText(`deploy with ${REF}`)).toBeTruthy();
    expect(core.queries).not.toContain("privacy.record.reveal");

    fireEvent.click(screen.getByRole("button", { name: "Show original" }));
    expect(await screen.findByText("original-value")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide original" }));
    await waitFor(() => expect(screen.queryByText("original-value")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: i18n.t("settings.privacy.lists.allow") }));
    expect(core.dispatched).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Lower protection" }));
    await waitFor(() =>
      expect(core.dispatched).toEqual([{ name: "privacy.record.allow", payload: { ref: REF } }]),
    );
  });

  it("tests masking in a dialog that forgets everything on close", async () => {
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Test masking" }));
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text to check" });
    fireEvent.click(screen.getByRole("button", { name: "Fill example" }));
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
    expect((await screen.findByText(REF)).tagName).toBe("MARK");
    expect(screen.getByText("Currently off: Personal information")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: i18n.t("common.close") }));
    await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Test masking" }));
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text to check" }).value).toBe(
      "",
    );
    expect(screen.queryByText(REF)).toBeNull();
  });

  it("turns recognition on at once and confirms before turning it off", async () => {
    STATUS.personal = true;
    try {
      renderPage();
      fireEvent.click(await screen.findByRole("switch", { name: "Recognize names and addresses" }));
      await waitFor(() =>
        expect(core.dispatched).toEqual([
          { name: "privacy.model.set", payload: { enabled: true } },
        ]),
      );
      cleanup();
      core.dispatched.length = 0;
      core.modelEnabled = true;

      renderPage();
      fireEvent.click(await screen.findByRole("switch", { name: "Recognize names and addresses" }));
      expect(core.dispatched).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: "Lower protection" }));
      await waitFor(() =>
        expect(core.dispatched).toEqual([
          { name: "privacy.model.set", payload: { enabled: false } },
        ]),
      );
    } finally {
      STATUS.personal = false;
    }
  });

  it("picks and deletes models in a dialog, confirming large downloads and deletions", async () => {
    STATUS.personal = true;
    core.modelEnabled = true;
    try {
      renderPage();
      fireEvent.click(await screen.findByRole("button", { name: "Choose model" }));
      // The model in use cannot be deleted from under recognition.
      expect(screen.queryByRole("button", { name: "Delete: AstrLink Guard" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Use: OpenAI Privacy Filter" }));
      expect(core.dispatched).toEqual([]);
      fireEvent.click(await screen.findByRole("button", { name: "Download" }));
      await waitFor(() =>
        expect(core.dispatched).toEqual([
          { name: "privacy.model.set", payload: { enabled: true, model: "privacy-filter" } },
        ]),
      );
      // The reply reports recognition off, so the installed model may go now.
      fireEvent.click(await screen.findByRole("button", { name: "Delete: AstrLink Guard" }));
      expect(core.dispatched).toHaveLength(1);
      fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
      await waitFor(() =>
        expect(core.dispatched[1]).toEqual({
          name: "privacy.model.remove",
          payload: { model: "astrlink-guard" },
        }),
      );
    } finally {
      STATUS.personal = false;
    }
  });

  it("is read-only on a remote shell", async () => {
    core.remote = true;
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Manage: Custom masked terms" }));
    await screen.findByText("Hidden (length 6)");
    expect(core.queries).not.toContain("privacy.records");
    expect(core.queries).not.toContain("privacy.model.status");
    expect(screen.queryByRole("button", { name: "Test masking", hidden: true })).toBeNull();
    for (const toggle of screen.getAllByRole<HTMLButtonElement>("switch", { hidden: true })) {
      expect(toggle.disabled).toBe(true);
    }
    for (const name of ["Show values", "Add", "Remove"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });
});

describe("privacy error classification", () => {
  it("recognizes business codes and the held-back message", () => {
    for (const input of [
      { message: "request failed", code: -32000, data: { code: "PRIVACY_NO_DETECTOR" } },
      { message: "request failed", code: "PRIVACY_DETECT_FAILED" },
      "Error: Request held back: detector failed with timeout",
    ]) {
      expect(classifyError(input).category).toBe("privacyBlocked");
    }
  });
});
