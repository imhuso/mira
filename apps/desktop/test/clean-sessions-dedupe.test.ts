import { describe, expect, it } from "vitest";
import { dedupeCleanGroups } from "../src/components/clean-sessions-dialog.tsx";

describe("dedupeCleanGroups", () => {
  it("shows each root session once, in the most specific group", () => {
    const out = dedupeCleanGroups({
      archivable: ["a", "b", "c"],
      needsWrapUp: ["d", "b"],
      undetermined: ["e", "d"],
      superseded: ["b"],
      orphanedPrs: ["c", "b"],
    });
    expect(out).toEqual({
      superseded: ["b"],
      orphanedPrs: ["c"],
      needsWrapUp: ["d"],
      pendingWork: [],
      undetermined: ["e"],
      archivable: ["a"],
    });
  });

  it("tolerates Cores without the superseded / orphanedPrs groups", () => {
    const out = dedupeCleanGroups({
      archivable: ["a"],
      needsWrapUp: [],
      undetermined: ["u"],
    });
    expect(out.superseded).toEqual([]);
    expect(out.orphanedPrs).toEqual([]);
    expect(out.archivable).toEqual(["a"]);
    expect(out.undetermined).toEqual(["u"]);
  });
});
