// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useWorktreeMode, type WorktreeMode } from "../src/components/use-worktree-mode.ts";
import { useSessionStore } from "../src/store/session-store.ts";
import type { SessionSummary } from "../src/store/session/types.ts";

const initial = useSessionStore.getState();

function Probe({ onMode }: { readonly onMode: (mode: WorktreeMode) => void }) {
  onMode(useWorktreeMode("/repo"));
  return null;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  useSessionStore.setState(initial, true);
});

function session(patch: Partial<SessionSummary> & { readonly id: string }): SessionSummary {
  return { runtimeId: "pi", cwd: "/repo", status: "idle", createdAt: 1, ...patch } as SessionSummary;
}

/** The mode as shown while the last of `sessions` is open. */
function modeFor(...sessions: SessionSummary[]): WorktreeMode {
  useSessionStore.setState({
    sessions,
    sessionsById: Object.fromEntries(sessions.map((s) => [s.id, s])),
    activeSessionId: sessions.at(-1)!.id,
  });
  const modes: WorktreeMode[] = [];
  const root = createRoot(document.createElement("div"));
  act(() => root.render(createElement(Probe, { onMode: (mode) => modes.push(mode) })));
  act(() => root.unmount());
  return modes.at(-1)!;
}

const pending = { enabled: true, repoRoot: "/repo", projectWorktreeDir: "/wt/repo" };
const bound = { ...pending, path: "/wt/repo/a", branch: "fix/a" };

describe("useWorktreeMode", () => {
  it("can be toggled only while the session and its agents are idle", () => {
    expect(modeFor(session({ id: "s", worktree: pending })).locked).toBe(false);
    expect(modeFor(session({ id: "s", worktree: pending, status: "running" })).lockedHint).toBe(
      "branchChip.worktreeRunningHint",
    );
    expect(
      modeFor(
        session({ id: "s", worktree: pending, activity: { state: "waiting_agents", since: 1, lastEventAt: 1 } }),
      ).lockedHint,
    ).toBe("branchChip.worktreeAgentsRunningHint");
    expect(
      modeFor(session({ id: "s", worktree: pending, waitingAgentNames: ["coder"] })).lockedHint,
    ).toBe("branchChip.worktreeAgentsRunningHint");
  });

  it("shows the bound worktree and locks the mode", () => {
    expect(modeFor(session({ id: "s", worktree: bound, cwd: "/wt/repo/a" }))).toMatchObject({
      enabled: true,
      locked: true,
      createdPath: "/wt/repo/a",
      createdBranch: "fix/a",
    });
  });

  it("shows the lead's worktree in an agent session only when the agent works in it", () => {
    const lead = session({ id: "lead", worktree: bound, cwd: "/wt/repo/a" });
    expect(
      modeFor(lead, session({ id: "a", parentSessionId: "lead", cwd: "/wt/repo/a" })),
    ).toMatchObject({ createdPath: "/wt/repo/a", locked: true });
    expect(
      modeFor(lead, session({ id: "a", parentSessionId: "lead", cwd: "/repo" })),
    ).toMatchObject({
      createdPath: undefined,
      enabled: false,
      lockedHint: "branchChip.worktreeAgentSessionHint",
    });
  });
});
