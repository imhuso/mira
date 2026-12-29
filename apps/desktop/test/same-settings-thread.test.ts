import { beforeEach, describe, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { startThreadWithSameSettings } from "../src/lib/project-actions.ts";
import { useProjectsStore } from "../src/store/projects-store.ts";
import { resetSessionStore, useSessionStore } from "../src/store/session-store.ts";
import type { DesktopModelEntry, SessionSummary } from "../src/store/session/types.ts";
import { useToastStore } from "../src/store/toast-store.ts";

const entry = {
  ref: "acme/fast",
  id: "fast",
  provider: "acme",
  available: true,
} as DesktopModelEntry;

const source = {
  id: "s-1",
  runtimeId: "pi",
  cwd: "/tmp/repo-worktrees/a",
  projectCwd: "/tmp/repo",
  worktree: true,
  status: "running",
  createdAt: 1,
  model: { id: "fast", provider: "acme" },
  thinkingLevel: "high",
  permissionMode: "full-speed",
  permissionSource: "session",
} as unknown as SessionSummary;

describe("new thread with the same settings", () => {
  beforeEach(() => {
    resetSessionStore();
    useToastStore.setState({ items: [] });
    useSessionStore.setState({
      sessions: [source],
      activeSessionId: "s-1",
      cwd: source.cwd,
      modelEntries: [entry],
      messagesBySession: { "s-1": [] },
    });
  });

  it("opens a draft in the project with the thread's settings and creates nothing", () => {
    startThreadWithSameSettings(source);
    const state = useSessionStore.getState();
    expect(state.activeSessionId).toBeNull();
    expect(state.cwd).toBe("/tmp/repo");
    expect(state.selectedModel).toEqual(source.model);
    expect(state.pendingThinkingLevel).toBe("high");
    expect(state.pendingPermissionMode).toBe("full-speed");
    expect(state.sessions).toContain(source);
    expect(
      useProjectsStore.getState().projects.some((p) => p.path === source.cwd),
    ).toBe(false);
    expect(useToastStore.getState().items).toHaveLength(0);
  });

  it("falls back to the default and says so when the model is gone", () => {
    useSessionStore.setState({ modelEntries: [{ ...entry, available: false }] });
    startThreadWithSameSettings(source);
    const state = useSessionStore.getState();
    expect(state.selectedModel).toBeNull();
    expect(state.pendingThinkingLevel).toBeNull();
    expect(state.pendingPermissionMode).toBe("full-speed");
    expect(useToastStore.getState().items).toHaveLength(1);
  });
});
