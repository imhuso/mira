import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

const doc = (sessionId: string, content: string) => ({
  sessionId,
  cwd: "/repo",
  title: `title ${sessionId}`,
  recap: "",
  content,
  updatedAt: 1,
});

describe("session search index rowid drift", () => {
  it("rebuilds drifted FTS rowids on open so new sessions index instead of failing with constraint failed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-sqlite-"));
    const dbPath = path.join(tmpDir, "state.sqlite");
    try {
      const first = createSqliteStore({ filename: dbPath });
      await first.sessionSearch!.upsert(doc("a", "alpha_needle"));
      await first.sessionSearch!.upsert(doc("b", "beta_needle"));
      await first.close();

      // Legacy drift: simulate a legacy non-external-content FTS table whose rowids drifted from doc rowids.
      const raw = new DatabaseSync(dbPath);
      raw.exec("DROP TABLE session_fts");
      raw.exec(
        "CREATE VIRTUAL TABLE session_fts USING fts5(session_id UNINDEXED, title, recap, content, cwd, tokenize = 'unicode61')",
      );
      raw.exec(
        "INSERT INTO session_fts (rowid, session_id, title, recap, content, cwd) VALUES (3, 'a', 't', '', 'alpha_needle', '/repo'), (7, 'b', 't', '', 'beta_needle', '/repo')",
      );
      raw.close();

      const store = createSqliteStore({ filename: dbPath });
      await store.sessionSearch!.upsert(doc("c", "gamma_needle"));
      expect(
        (await store.sessionSearch!.search("gamma_needle")).map((h) => h.sessionId),
      ).toEqual(["c"]);
      expect(
        (await store.sessionSearch!.search("alpha_needle")).map((h) => h.sessionId),
      ).toEqual(["a"]);
      expect(await store.sessionSearch!.remove("a")).toBe(true);
      expect(await store.sessionSearch!.search("alpha_needle")).toEqual([]);
      expect(
        (await store.sessionSearch!.search("beta_needle")).map((h) => h.sessionId),
      ).toEqual(["b"]);
      await store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
