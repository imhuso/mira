// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { ShellCodeBlockActions } from "../src/components/ShellCodeBlockActions.tsx";
import { Dialog } from "../src/components/ui/dialog.tsx";
import { getCoreClient, useSessionStore } from "../src/store/session-store.ts";

const DANGEROUS = "cd app && rm -rf dist";
let dispatch: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  useSessionStore.setState({ activeSessionId: "s1", messagesBySession: {} });
  dispatch = vi.spyOn(getCoreClient(), "dispatch").mockResolvedValue({ ok: true } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useSessionStore.setState({ activeSessionId: null });
});

const show = (code: string) => render(<ShellCodeBlockActions code={code} rawLang="bash" />);
const confirmRun = () =>
  fireEvent.click(
    screen.getAllByRole("button", { name: "Run" }).find((b) => b.closest('[role$="dialog"]'))!,
  );

async function chooseFromMenu(name: RegExp) {
  const menu = screen.getByTestId("codeblock-shell-menu");
  menu.focus();
  fireEvent.keyDown(menu, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name }));
}

describe("running a code block", () => {
  it("runs a harmless command at once", async () => {
    show("ls -la");
    fireEvent.click(screen.getByTestId("codeblock-shell-run"));
    await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("shows the whole command first, and cancelling runs nothing", () => {
    const code = "cd app\nbun install\nbun run build";
    show(code);
    fireEvent.click(screen.getByTestId("codeblock-shell-run"));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(screen.getByTestId("shell-confirm-command").textContent).toBe(code);
    expect(document.activeElement?.textContent).toBe("Cancel");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    [/Visible to AI/, { includeInContext: true, autoContinue: false }],
    [/Run Locally/, { includeInContext: false, autoContinue: false }],
    [/Run & Continue/, { includeInContext: true, autoContinue: true }],
  ])("asks for the menu entry %s and then runs it as chosen", async (name, expected) => {
    show(DANGEROUS);
    await chooseFromMenu(name);
    await screen.findByRole("alertdialog");
    expect(dispatch).not.toHaveBeenCalled();
    confirmRun();
    await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
    expect(dispatch).toHaveBeenCalledWith({
      name: "session.runShell",
      payload: expect.objectContaining({ command: DANGEROUS, ...expected }),
    });
  });

  it("also asks before opening a terminal that runs it", async () => {
    show(DANGEROUS);
    await chooseFromMenu(/External Terminal/);
    await screen.findByRole("alertdialog");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("asks in a stacked dialog when the block sits in a modal one", async () => {
    render(
      <Dialog open onClose={() => {}} ariaLabel="Parent">
        <ShellCodeBlockActions code={DANGEROUS} rawLang="bash" />
      </Dialog>,
    );
    fireEvent.click(screen.getByTestId("codeblock-shell-run"));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect((await screen.findByTestId("shell-confirm-command")).textContent).toBe(DANGEROUS);
    expect(document.activeElement?.textContent).toBe("Cancel");
    confirmRun();
    await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1));
  });
});
