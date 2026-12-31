// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AutomationRunHistoryView } from "../src/components/automations/AutomationRunHistoryView.tsx";
import { ensureLanguageLoaded, i18n } from "../src/i18n/index.ts";
import type { AutomationView } from "../src/store/automations-store.ts";

afterEach(cleanup);

function renderHistory(enabledChanges?: AutomationView["state"]["enabledChanges"]) {
  const onJumpToSession = vi.fn();
  const automation: AutomationView = {
    id: "a1",
    name: "Nightly",
    scope: { kind: "global" },
    enabled: true,
    trigger: { kind: "manual" },
    action: { kind: "notify", message: "hi" },
    policy: {
      overlap: "skip",
      catchUp: "skip",
      jitterSeconds: 0,
      maxItemsPerRun: 1,
      maxActiveSessions: 1,
      runTimeoutMinutes: 1,
      maxConsecutiveFailures: 3,
      notify: { on: [] },
    },
    createdAt: 1,
    updatedAt: 1,
    state: {
      consecutiveFailures: 0,
      baselineDone: true,
      ...(enabledChanges ? { enabledChanges } : {}),
    },
    activeSessions: 0,
    maxActiveSessions: 1,
  };
  render(
    <AutomationRunHistoryView
      automation={automation}
      runs={[]}
      isRunningNow={false}
      onRefresh={vi.fn()}
      onRunNow={vi.fn()}
      onCancelRun={vi.fn()}
      onResetSeen={vi.fn(async () => 0)}
      onJumpToSession={onJumpToSession}
    />,
  );
  return onJumpToSession;
}

it("shows what switched the automation and opens the agent session", async () => {
  await ensureLanguageLoaded("en");
  await i18n.changeLanguage("en");
  const onJumpToSession = renderHistory([
    { at: 2, enabled: true, source: "agent", sessionId: "s1" },
    { at: 1, enabled: false, source: "failures", reason: "poll timed out" },
  ]);
  screen.getByText("Turned on");
  screen.getByText("Repeated failures");
  screen.getByText("poll timed out");
  fireEvent.click(screen.getByRole("button", { name: "Open session" }));
  expect(onJumpToSession).toHaveBeenCalledWith("s1");
});

it("hides the section for automations without recorded changes", async () => {
  await ensureLanguageLoaded("en");
  await i18n.changeLanguage("en");
  renderHistory();
  expect(screen.queryByText("On/off changes")).toBeNull();
});
