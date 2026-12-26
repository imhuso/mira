import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

describe("SqliteStore E5-E8 extensions (FTS5, promptHistory, commandUsage)", () => {
  it("indexes and searches sessions by title, recap, and content (English FTS5 + CJK substring)", async () => {
    const store = createSqliteStore({ filename: ":memory:" });

    await store.sessionSearch.upsert({
      sessionId: "sess-1",
      cwd: "/tmp/proj-a",
      projectCwd: "/tmp/proj-a",
      title: "Fix authentication refresh flow",
      recap: "Updated JWT expiry handling and added unit tests",
      content: "We investigated token rotation and fixed race conditions.",
      updatedAt: 1000,
    });
    await store.sessionSearch.upsert({
      sessionId: "sess-2",
      cwd: "/tmp/proj-b",
      projectCwd: "/tmp/proj-b",
      title: "修复分页查询性能问题",
      recap: "优化了索引并减少全表扫描",
      content: "在订单列表接口中增加了联合索引。",
      updatedAt: 2000,
    });

    const engHits = await store.sessionSearch.search("authentication");
    expect(engHits.map((h) => h.sessionId)).toEqual(["sess-1"]);

    const recapHits = await store.sessionSearch.search("JWT");
    expect(recapHits.map((h) => h.sessionId)).toEqual(["sess-1"]);

    const cjkHits = await store.sessionSearch.search("分页查询");
    expect(cjkHits.map((h) => h.sessionId)).toEqual(["sess-2"]);

    // Session ID search: exact, UUID prefix, suffix, #prefix, compact hyphenless, and no short-query UUID false positives
    await store.sessionSearch.upsert({
      sessionId: "01020304-5678-7abc-8def-111122223333",
      cwd: "/tmp/proj-c",
      projectCwd: "/tmp/proj-c",
      title: "无关标题",
      recap: "",
      content: "无关内容",
      updatedAt: 3000,
    });
    expect(
      (
        await store.sessionSearch.search(
          "01020304-5678-7abc-8def-111122223333",
        )
      ).map((h) => h.sessionId),
    ).toContain("01020304-5678-7abc-8def-111122223333");
    expect(
      (await store.sessionSearch.search("01020304")).map((h) => h.sessionId),
    ).toEqual(["01020304-5678-7abc-8def-111122223333"]);
    expect(
      (await store.sessionSearch.search("111122223333")).map((h) => h.sessionId),
    ).toEqual(["01020304-5678-7abc-8def-111122223333"]);
    expect(
      (await store.sessionSearch.search("#5678-7abc")).map((h) => h.sessionId),
    ).toEqual(["01020304-5678-7abc-8def-111122223333"]);
    expect(
      (
        await store.sessionSearch.search(
          "0102030456787abc8def111122223333",
        )
      ).map((h) => h.sessionId),
    ).toEqual(["01020304-5678-7abc-8def-111122223333"]);
    expect(
      (await store.sessionSearch.search("ab")).map((h) => h.sessionId),
    ).not.toContain("01020304-5678-7abc-8def-111122223333");

    const removed = await store.sessionSearch.remove("sess-1");
    expect(removed).toBe(true);
    const afterRemove = await store.sessionSearch.search("authentication");
    expect(afterRemove).toEqual([]);

    await store.close();
  });

  it("deduplicates prompt history, prioritizes current cwd, and prunes to maxEntries", async () => {
    const store = createSqliteStore({ filename: ":memory:" });

    await store.promptHistory.record({
      text: "run tests",
      cwd: "/proj/a",
      createdAt: 100,
      updatedAt: 100,
    });
    await store.promptHistory.record({
      text: "run   tests",
      cwd: "/proj/a",
      createdAt: 200,
      updatedAt: 200,
    });
    await store.promptHistory.record({
      text: "build release",
      cwd: "/proj/b",
      createdAt: 300,
      updatedAt: 300,
    });

    // Prioritizing /proj/a puts "run tests" ahead of newer /proj/b entry
    const forA = await store.promptHistory.search({ cwd: "/proj/a" });
    expect(forA.map((e) => e.text)).toEqual(["run   tests", "build release"]);
    expect(forA[0]?.count).toBe(2);

    // Prune to 1 entry keeps the most recently updated entry
    const pruned = await store.promptHistory.prune(1);
    expect(pruned).toBe(1);
    expect(await store.promptHistory.count()).toBe(1);

    await store.close();
  });

  it("tracks slash command usage counts and timestamps", async () => {
    const store = createSqliteStore({ filename: ":memory:" });

    await store.commandUsage.record("review", 1000);
    await store.commandUsage.record("review", 2000);
    await store.commandUsage.record("plan", 3000);

    const list = await store.commandUsage.list();
    expect(list.map((r) => [r.name, r.count])).toEqual([
      ["review", 2],
      ["plan", 1],
    ]);

    const rev = await store.commandUsage.get("review");
    expect(rev?.lastUsedAt).toBe(2000);

    await store.close();
  });
});
