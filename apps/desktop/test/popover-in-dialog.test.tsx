// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelRedirectTestDialog } from "../src/components/settings/ModelRedirectTestDialog.tsx";
import { ModelHealthBanner } from "../src/components/settings/ModelHealthBanner.tsx";
import { Dialog } from "../src/components/ui/dialog.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../src/components/ui/popover.tsx";
import { useSessionStore } from "../src/store/session-store.ts";

beforeEach(() => {
  useSessionStore.setState({ modelHealthEntries: [] });
});

afterEach(() => {
  cleanup();
  useSessionStore.setState({ modelHealthEntries: [] });
});

describe("Popover inside Dialog", () => {
  it("opens and stays interactive with pointer-events-auto inside a modal Dialog", () => {
    render(
      <Dialog open onClose={() => {}} ariaLabel="Route preview">
        <Popover>
          <PopoverTrigger asChild>
            <button type="button">Pick model</button>
          </PopoverTrigger>
          <PopoverContent data-testid="popover-body">
            <input aria-label="Search models" />
          </PopoverContent>
        </Popover>
      </Dialog>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Pick model" }));
    const content = screen.getByTestId("popover-body");
    expect(content).toBeTruthy();
    expect(content.className).toContain("pointer-events-auto");
    expect(screen.getByLabelText("Search models")).toBeTruthy();
  });
});

describe("ModelHealthBanner", () => {
  it("renders nothing when there are no cooling entries", () => {
    const { container } = render(<ModelHealthBanner />);
    expect(container.firstChild).toBeNull();
  });

  it("toggles expansion by clicking the full header row and uses hairline dividers", () => {
    const future = Date.now() + 5 * 60_000;
    useSessionStore.setState({
      modelHealthEntries: [
        {
          key: "magpie/claude-opus-4-5",
          scope: "model",
          provider: "magpie",
          modelId: "claude-opus-4-5",
          kind: "rate-limit",
          state: "cooling",
          reason: "rate_limit",
          since: Date.now() - 10_000,
          until: future,
          consecutiveFailures: 2,
        },
        {
          key: "magpie/gpt-5",
          scope: "model",
          provider: "magpie",
          modelId: "gpt-5",
          kind: "upstream-down",
          state: "cooling",
          reason: "timeout",
          since: Date.now() - 5_000,
          until: future,
          consecutiveFailures: 1,
        },
      ],
    });

    const { container } = render(<ModelHealthBanner />);
    const region = screen.getByRole("region");
    expect(region.className).toContain("border-[var(--border)]");
    expect(region.className).not.toContain("bg-[var(--warning)]/10");

    const toggle = screen.getByRole("button", { expanded: false });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    const list = container.querySelector(".divide-y");
    expect(list).not.toBeNull();
    expect(screen.getByText("Claude Opus 4.5").closest("[data-model-display='inline']")).toBeTruthy();
    expect(screen.getByText("GPT-5").closest("[data-model-display='inline']")).toBeTruthy();
  });
});

describe("ModelRedirectTestDialog", () => {
  it("opens the ModelPicker popover when the trigger button is clicked", () => {
    render(<ModelRedirectTestDialog open onClose={() => {}} />);
    const trigger = screen.getByRole("button", { name: /pick|选择/i });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(document.querySelector("[data-radix-popper-content-wrapper]")).not.toBeNull();
  });
});
