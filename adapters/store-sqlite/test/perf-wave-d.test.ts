import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore } from "../src/index.ts";

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-wave-d-"));
  tempDirs.push(dir);
  return path.join(dir, "state.sqlite");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Perf Wave D: SQLite event_kind index & persisted search cursor", () => {
  it("populates event_kind on append/appendBatch and filters via EventQuery.eventKinds", async () => {
    const dbPath = createTempDbPath();
    const store = new SqliteStore({ filename: dbPath });
    try {
      await store.events.append({
        streamId: "s-kind",
        type: "session.event",
        payload: { event: { type: "text.delta", text: "hello" } },
      });
      await store.events.appendBatch!([
        {
          streamId: "s-kind",
          type: "session.event",
          payload: { event: { type: "thinking.delta", text: "hmm" } },
        },
        {
          streamId: "s-kind",
          type: "session.event",
          payload: { event: { type: "file.changed", path: "src/a.ts" } },
        },
        {
          streamId: "s-kind",
          type: "session.event",
          payload: { event: { type: "tool.start", id: "t1", name: "edit" } },
        },
        {
          streamId: "s-kind",
          type: "session.event",
          payload: { event: { type: "text.delta", text: "world" } },
        },
      ]);

      const writeRows = await store.events.read({
        streamId: "s-kind",
        type: "session.event",
        eventKinds: ["file.changed", "tool.start"],
      });
      expect(writeRows).toHaveLength(2);
      expect(
        writeRows.map(
          (r) => (r.payload as { event: { type: string } }).event.type,
        ),
      ).toEqual(["file.changed", "tool.start"]);

      const singleKind = await store.events.read({
        streamId: "s-kind",
        eventKinds: ["file.changed"],
      });
      expect(singleKind).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("persists session_search_docs.last_indexed_seq across restarts via getDocState", async () => {
    const dbPath = createTempDbPath();
    const store1 = new SqliteStore({ filename: dbPath });
    try {
      expect(await store1.sessionSearch.getDocState?.("s-search")).toBeUndefined();
      await store1.sessionSearch.upsert({
        sessionId: "s-search",
        cwd: "/repo/mira",
        title: "Perf Audit",
        recap: "Wave D",
        content: "initial searchable content",
        updatedAt: 1000,
        lastIndexedSeq: 42,
      });
      // Touch-only update with unchanged text must still advance last_indexed_seq monotonically
      await store1.sessionSearch.upsert({
        sessionId: "s-search",
        cwd: "/repo/mira",
        title: "Perf Audit",
        recap: "Wave D",
        content: "initial searchable content",
        updatedAt: 2000,
        lastIndexedSeq: 77,
      });
    } finally {
      store1.close();
    }

    const store2 = new SqliteStore({ filename: dbPath });
    try {
      const state = await store2.sessionSearch.getDocState?.("s-search");
      expect(state).toEqual({
        lastIndexedSeq: 77,
        content: "initial searchable content",
      });
    } finally {
      store2.close();
    }
  });
});
