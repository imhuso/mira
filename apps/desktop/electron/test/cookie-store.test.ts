import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeEncryptedCookies } from "../cookie-store.ts";

let userData: string;

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "mira-cookie-store-"));
});

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

function createStore(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "Cookies");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE cookies(name TEXT NOT NULL, value TEXT NOT NULL, encrypted_value BLOB NOT NULL)");
  const insert = db.prepare("INSERT INTO cookies VALUES (?, ?, ?)");
  insert.run("encrypted", "", Buffer.from("v10secret"));
  insert.run("plain", "kept", Buffer.alloc(0));
  db.close();
  return file;
}

function cookieNames(file: string): unknown[] {
  const db = new DatabaseSync(file);
  try {
    return db.prepare("SELECT name FROM cookies").all().map((row) => row.name);
  } finally {
    db.close();
  }
}

describe("removeEncryptedCookies", () => {
  it("keeps plain cookies in the default session and every partition, and can run again", () => {
    const stores = [
      createStore(userData),
      createStore(path.join(userData, "Partitions", "profile-a")),
      createStore(path.join(userData, "Partitions", "profile-b", "Network")),
    ];
    const errors: string[] = [];
    expect(removeEncryptedCookies(userData, (file) => errors.push(file))).toBe(3);
    for (const store of stores) expect(cookieNames(store)).toEqual(["plain"]);
    expect(removeEncryptedCookies(userData, (file) => errors.push(file))).toBe(0);
    expect(errors).toEqual([]);
  });

  it("reports an unreadable store and still cleans the others", () => {
    const broken = path.join(userData, "Cookies");
    fs.writeFileSync(broken, "not a database");
    const good = createStore(path.join(userData, "Partitions", "profile-a"));
    const errors: string[] = [];
    expect(removeEncryptedCookies(userData, (file) => errors.push(file))).toBe(1);
    expect(errors).toEqual([broken]);
    expect(cookieNames(good)).toEqual(["plain"]);
  });

  it("does nothing on a new install", () => {
    expect(
      removeEncryptedCookies(userData, (_file, err) => {
        throw err;
      }),
    ).toBe(0);
    expect(fs.readdirSync(userData)).toEqual([]);
  });
});
