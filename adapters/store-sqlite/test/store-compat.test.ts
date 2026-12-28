import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteStore } from "../src/index.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-store-compat-"));
  dbPath = path.join(dir, "state.sqlite");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function insertCompressed(streamId: string, kind: string, payload: unknown): void {
  const raw = new DatabaseSync(dbPath);
  raw
    .prepare(
      "INSERT INTO event_log (id, type, timestamp, stream_id, payload_json, event_kind) VALUES (?, 'session.event', ?, ?, ?, ?)",
    )
    .run(
      `${streamId}-${kind}`,
      NOW - 20 * DAY_MS,
      streamId,
      Buffer.concat([
        Buffer.from([0x4d, 0x5a, 0x01]),
        deflateRawSync(JSON.stringify(payload)),
      ]),
      kind,
    );
  raw.close();
}

describe("event compression", () => {
  const payload = (i: number) => ({
    event: { type: "tool.end", id: `t${i}`, output: `第 ${i} 行 repeated output `.repeat(100) },
  });
  const storedTypes = () => {
    const raw = new DatabaseSync(dbPath);
    const rows = raw
      .prepare("SELECT typeof(payload_json) AS t FROM event_log ORDER BY seq")
      .all() as Array<{ t: string }>;
    raw.close();
    return rows.map((r) => r.t);
  };

  it("writes plain JSON until it is turned on", async () => {
    const store = createSqliteStore({ filename: dbPath });
    await store.events.append({ type: "session.event", streamId: "s", payload: payload(0) });
    await store.close();
    expect(storedTypes()).toEqual(["text"]);
  });

  it("compresses old events step by step, continues after a restart, and keeps every payload", async () => {
    let store = createSqliteStore({ filename: dbPath });
    const short = { event: { type: "turn.end" } };
    for (let i = 0; i < 4; i++) {
      await store.events.append({ type: "session.event", streamId: "s", payload: payload(i) });
    }
    await store.events.append({ type: "session.event", streamId: "s", payload: short });

    const first = store.compressEvents(2);
    expect(first).toMatchObject({ done: false, progress: 0.4 });
    expect(first.savedBytes).toBeGreaterThan(0);
    expect(storedTypes()).toEqual(["blob", "blob", "text", "text", "text"]);
    await store.close();

    store = createSqliteStore({ filename: dbPath });
    expect(store.compressEvents(2).done).toBe(false);
    const last = store.compressEvents(2);
    expect(last.done).toBe(true);
    expect(last.savedBytes).toBeGreaterThan(first.savedBytes);
    await store.events.appendBatch!([
      { type: "session.event", streamId: "s", payload: payload(5) },
      { type: "session.event", streamId: "s", payload: short },
    ]);
    expect(storedTypes()).toEqual(["blob", "blob", "blob", "blob", "text", "blob", "text"]);
    const events = await store.events.read({ streamId: "s" });
    expect(events.map((e) => e.payload)).toEqual([
      payload(0), payload(1), payload(2), payload(3), short, payload(5), short,
    ]);

    store.compactStorage({ vacuum: true, prune: false });
    expect(store.compressEvents(10)).toMatchObject({
      looseBytes: 0,
      savedBytes: last.savedBytes,
    });
    await store.close();
  });

  it("notices space left behind by a build that compressed events before", async () => {
    const raw = createSqliteStore({ filename: dbPath });
    await raw.close();
    for (let i = 0; i < 200; i++) insertCompressed("s", `kind${i}`, payload(i));
    const db = new DatabaseSync(dbPath);
    db.exec("UPDATE event_log SET payload_json = zeroblob(3000)");
    db.exec("UPDATE event_log SET payload_json = zeroblob(300)");
    db.close();

    const store = createSqliteStore({ filename: dbPath });
    const before = store.compressEvents(1000);
    expect(before.savedBytes).toBe(0);
    expect(before.looseBytes).toBeGreaterThan(200_000);
    store.compactStorage({ vacuum: true, prune: false });
    expect(store.compressEvents(1000).looseBytes).toBe(0);
    await store.close();
  });
});

describe("databases written by newer builds", () => {
  it("reads compressed payloads next to plain ones", async () => {
    const plain = { event: { type: "text.delta", text: "plain" } };
    const compressed = { event: { type: "tool.end", output: "压缩 ".repeat(500) } };
    const store = createSqliteStore({ filename: dbPath });
    await store.events.append({ type: "session.event", streamId: "s", payload: plain });
    insertCompressed("s", "tool.end", compressed);

    const events = await store.events.read({ streamId: "s" });
    await store.close();
    expect(events.map((e) => e.payload)).toEqual([plain, compressed]);
  });

  it("prunes compressed payloads of old archived sessions", async () => {
    const store = createSqliteStore({ filename: dbPath });
    await store.kv.set("session:old", {
      id: "old",
      archived: true,
      archivedAt: NOW - 20 * DAY_MS,
    });
    insertCompressed("old", "usage", { event: { type: "usage", note: "x".repeat(500) } });
    insertCompressed("old", "tool.end", {
      event: { type: "tool.end", output: "y".repeat(9_000) },
    });

    const pruned = store.pruneStaleData(NOW);
    const events = await store.events.read<{ event: { output: string } }>({
      streamId: "old",
    });
    await store.close();
    expect(pruned.archivedToolPayloadsTrimmed).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload.event.output).toContain("archived summary truncated");
  });

  it("refuses a data format it cannot read and leaves the file unchanged", async () => {
    await createSqliteStore({ filename: dbPath }).close();
    const raw = new DatabaseSync(dbPath);
    raw.exec(
      "PRAGMA journal_mode = DELETE; CREATE TABLE store_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO store_meta VALUES ('min_reader_version', '27');",
    );
    raw.close();
    const before = fs.readFileSync(dbPath);

    expect(() => createSqliteStore({ filename: dbPath })).toThrow(/newer version of Mira/);
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
  });

  it("opens a newer schema whose data is still readable", async () => {
    await createSqliteStore({ filename: dbPath }).close();
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA user_version = 99;");
    raw.close();

    const store = createSqliteStore({ filename: dbPath });
    expect(await store.events.read({ streamId: "none" })).toEqual([]);
    await store.close();
  });
});
