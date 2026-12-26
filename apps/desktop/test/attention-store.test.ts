import type { AttentionItem } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import { applyAttentionDiff } from "../src/store/attention-store.ts";

describe("attention diff", () => {
  const item = (id: string, createdAt: number, title = id): AttentionItem => ({
    id,
    kind: "failed",
    title,
    summary: "",
    createdAt,
    actions: [],
  });

  it("adds, updates and removes items, newest first", () => {
    const prev = [item("a", 1), item("b", 2)];
    const next = applyAttentionDiff(prev, {
      added: [item("c", 3)],
      updated: [item("a", 1, "A2")],
      removedIds: ["b"],
      total: 2,
    });
    expect(next.map((x) => x.id)).toEqual(["c", "a"]);
    expect(next[1]!.title).toBe("A2");
  });

  it("ignores an added item that is already present", () => {
    const next = applyAttentionDiff([item("a", 1)], {
      added: [item("a", 1, "dup")],
      updated: [],
      removedIds: [],
      total: 1,
    });
    expect(next).toHaveLength(1);
    expect(next[0]!.title).toBe("a");
  });
});
