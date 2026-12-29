// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "../src/i18n/index.ts";
import { DecisionCard } from "../src/components/decision/PendingDecisions.tsx";
import { getCoreClient } from "../src/store/session-store.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("MCP sign-in card", () => {
  it("signs in from the card, stays usable while waiting, and offers a retry after a failure", async () => {
    await i18n.changeLanguage("en");
    let failLogin!: (err: Error) => void;
    const login = new Promise<unknown>((_resolve, reject) => {
      failLogin = reject;
    });
    const dispatch = vi
      .spyOn(getCoreClient(), "dispatch")
      .mockImplementation((command) =>
        command.name === "mcp.login" ? (login as never) : (Promise.resolve({}) as never),
      );
    render(
      <DecisionCard
        surface="docked"
        decision={{
          askId: "q1",
          sessionId: "s1",
          createdAt: 1,
          title: "Sign in",
          fields: [],
          mcpSignIn: { server: "cloud", cwd: "/repo" },
        }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    expect(dispatch).toHaveBeenCalledWith({
      name: "mcp.login",
      payload: { name: "cloud", cwd: "/repo" },
    });
    expect(screen.getByRole("button", { name: "Open the browser again" })).toBeTruthy();
    failLogin(new Error("timed out"));
    await waitFor(() => screen.getByRole("alert"));
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith({
        name: "session.answer",
        payload: { sessionId: "s1", askId: "q1", cancelled: true },
      }),
    );
  });
});
