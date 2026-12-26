import { describe, expect, test } from "vitest";
import { Kernel } from "@mira/kernel";
import type { Store } from "@mira/store-api";
import { HabitService } from "../src/habit-service.ts";
import type { MemoryService } from "../src/memory-service.ts";

function createMockStore(): Store {
  const kvMap = new Map<string, unknown>();
  return {
    kv: {
      get: async <T>(key: string) => kvMap.get(key) as T | undefined,
      set: async <T>(key: string, value: T) => {
        kvMap.set(key, value);
      },
      delete: async (key: string) => {
        kvMap.delete(key);
      },
    },
  } as unknown as Store;
}

describe("HabitService", () => {
  test("returns choice when >= 2 consistent records and no conflict", async () => {
    const kernel = new Kernel();
    const store = createMockStore();
    const recordedToMemory: Array<{
      content: string;
      context?: string;
      cwd?: string;
      global?: boolean;
    }> = [];
    const memory = {
      add: async (params: {
        content: string;
        context?: string;
        cwd?: string;
        global?: boolean;
      }) => {
        recordedToMemory.push(params);
        return { ok: true as const };
      },
    } as unknown as MemoryService;

    const habits = new HabitService(kernel, { store, memory });

    await habits.record({
      source: "owner",
      category: "merge",
      key: "squash",
      choice: "squash",
      cwd: "/tmp/my-project",
    });

    const afterOne = await habits.lookup({
      category: "merge",
      key: "squash",
      cwd: "/tmp/my-project",
    });
    expect(afterOne).toEqual({ choice: undefined, conflict: false, count: 1 });

    await habits.record({
      source: "owner",
      category: "merge",
      key: "squash",
      choice: "squash",
      cwd: "/tmp/my-project",
    });

    const afterTwo = await habits.lookup({
      category: "merge",
      key: "squash",
      cwd: "/tmp/my-project",
    });
    expect(afterTwo).toEqual({ choice: "squash", conflict: false, count: 2 });
    expect(recordedToMemory).toHaveLength(2);
    expect(recordedToMemory[0]?.global).toBe(false);
    expect(recordedToMemory[0]?.context).toBe("habit:merge:squash");
  });

  test("returns conflict=true when records disagree", async () => {
    const kernel = new Kernel();
    const store = createMockStore();
    const habits = new HabitService(kernel, { store });

    await habits.record({
      source: "owner",
      category: "merge",
      key: "strategy",
      choice: "squash",
      cwd: "/tmp/my-project",
    });
    await habits.record({
      source: "owner",
      category: "merge",
      key: "strategy",
      choice: "rebase",
      cwd: "/tmp/my-project",
    });

    const res = await habits.lookup({
      category: "merge",
      key: "strategy",
      cwd: "/tmp/my-project",
    });
    expect(res).toEqual({ choice: undefined, conflict: true, count: 2 });
  });

  test("hardGated always returns undefined choice", async () => {
    const kernel = new Kernel();
    const store = createMockStore();
    const habits = new HabitService(kernel, { store });

    await habits.record({
      source: "owner",
      category: "deploy",
      key: "prod",
      choice: "approve",
      cwd: "/tmp/my-project",
    });
    await habits.record({
      source: "owner",
      category: "deploy",
      key: "prod",
      choice: "approve",
      cwd: "/tmp/my-project",
    });

    const res = await habits.lookup({
      category: "deploy",
      key: "prod",
      cwd: "/tmp/my-project",
      hardGated: true,
    });
    expect(res).toEqual({ choice: undefined, conflict: false, count: 0 });
  });

  test("list and forget manage stored habit records", async () => {
    const kernel = new Kernel();
    const store = createMockStore();
    const habits = new HabitService(kernel, { store });

    const r1 = await habits.record({
      source: "owner",
      category: "merge",
      key: "k1",
      choice: "squash",
      cwd: "/tmp/my-project",
    });
    await habits.record({
      source: "owner",
      category: "lint",
      key: "k2",
      choice: "fix",
      cwd: "/tmp/my-project",
    });

    const all = await habits.list({ cwd: "/tmp/my-project" });
    expect(all).toHaveLength(2);

    const mergeOnly = await habits.list({
      cwd: "/tmp/my-project",
      category: "merge",
    });
    expect(mergeOnly).toHaveLength(1);

    const forgotten = await habits.forget({
      id: r1!.id,
      cwd: "/tmp/my-project",
    });
    expect(forgotten).toEqual({ ok: true, id: r1!.id, removed: 1 });

    const remaining = await habits.list({ cwd: "/tmp/my-project" });
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.category).toBe("lint");
  });

  test("never learns from untrusted sources", async () => {
    const habits = new HabitService(new Kernel(), { store: createMockStore() });
    for (let i = 0; i < 3; i++) {
      expect(
        await habits.record({
          source: "untrusted",
          category: "merge",
          key: "auto",
          choice: "merge",
          cwd: "/tmp/p",
        }),
      ).toBeUndefined();
    }
    expect(await habits.list({ cwd: "/tmp/p" })).toHaveLength(0);
    expect(
      (await habits.lookup({ category: "merge", key: "auto", cwd: "/tmp/p" }))?.choice,
    ).toBeUndefined();
  });
});
