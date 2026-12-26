import type { DaemonStatus } from "@mira/ui-api";
import { describe, expect, test } from "vitest";
import { computeNextState } from "../src/store/daemon-store.ts";

const status = (version: string, extra: Partial<DaemonStatus> = {}): DaemonStatus =>
  ({
    supported: true,
    installed: true,
    running: true,
    mode: "launchd",
    version,
    logPath: "/tmp/core.log",
    ...extra,
  }) as DaemonStatus;

describe("daemon version banner direction", () => {
  test("older service waiting for idle handoff is pending, not a stale UI", () => {
    const s = computeNextState(null, status("0.0.3", { pendingRestart: true }), "0.0.4");
    expect(s).toMatchObject({ uiOutdated: false, daemonPending: true });
  });

  test("older service that waits for nothing does not announce a switch", () => {
    const s = computeNextState(null, status("0.0.3"), "0.0.4");
    expect(s).toMatchObject({ uiOutdated: false, daemonPending: false });
  });

  test("newer service marks the UI outdated", () => {
    const s = computeNextState(null, status("0.0.5"), "0.0.4");
    expect(s).toMatchObject({ uiOutdated: true, daemonPending: false });
  });

  test("same version shows nothing; a build swap after launch still marks the UI outdated", () => {
    const first = computeNextState(null, status("0.0.4", { commit: "a" }), "0.0.4");
    expect(first).toMatchObject({ uiOutdated: false, daemonPending: false });
    const swapped = computeNextState(
      first.baselineVersionId,
      status("0.0.4", { commit: "b" }),
      "0.0.4",
    );
    expect(swapped.uiOutdated).toBe(true);
  });

  test("a stable service makes the beta UI of the same version stale", () => {
    expect(computeNextState(null, status("0.0.5"), "0.0.5-beta.2")).toMatchObject({
      uiOutdated: true,
      daemonPending: false,
    });
  });

  test("switching to an older service while the window is open asks to reopen it", () => {
    const first = computeNextState(null, status("0.0.5-beta.1"), "0.0.5-beta.1");
    expect(computeNextState(first.baselineVersionId, status("0.0.4"), "0.0.5-beta.1")).toMatchObject({
      uiOutdated: true,
      daemonPending: false,
    });
  });
});
