import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  importLegacyWebState,
  LEGACY_STATE_ALLOWLIST,
  LEGACY_STATE_MARKER_FILE_NAME,
  markLegacyStateImported,
} from "../legacy-state.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function encodePersistenceString(value: string): Buffer {
  const isLatin1 = /^[\x00-\xff]*$/.test(value);
  const bytes = Buffer.from(value, isLatin1 ? "latin1" : "utf16le");
  const header = Buffer.allocUnsafe(5);
  header.writeUInt32LE(value.length, 0);
  header.writeUInt8(isLatin1 ? 1 : 0, 4);
  return Buffer.concat([header, bytes]);
}

function encodeSecurityOrigin(protocol: string, host: string, port: number | null): Buffer {
  const parts = [encodePersistenceString(protocol), encodePersistenceString(host)];
  if (port === null) {
    parts.push(Buffer.from([0]));
  } else {
    const portBuf = Buffer.allocUnsafe(3);
    portBuf.writeUInt8(1, 0);
    portBuf.writeUInt16LE(port, 1);
    parts.push(portBuf);
  }
  return Buffer.concat(parts);
}

function encodeClientOrigin(
  top: { protocol: string; host: string; port: number | null },
  client: { protocol: string; host: string; port: number | null } = top,
): Buffer {
  return Buffer.concat([
    encodeSecurityOrigin(top.protocol, top.host, top.port),
    encodeSecurityOrigin(client.protocol, client.host, client.port),
  ]);
}

function encodeUtf16LeBlob(value: string): Buffer {
  return Buffer.from(value, "utf16le");
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function setupMacUnifiedDb(
  homeDir: string,
  bundleId: string,
  hashDirName: string,
  originBuf: Buffer,
  entries: Record<string, string | Buffer | number | null>,
  opts?: { keepWalOpen?: boolean; walEntries?: Record<string, string> },
): { dbPath: string; localStorageDir: string; db?: DatabaseSync } {
  const originDir = path.join(
    homeDir,
    "Library",
    "WebKit",
    bundleId,
    "WebsiteData",
    "Default",
    hashDirName,
    hashDirName,
  );
  const localStorageDir = path.join(originDir, "LocalStorage");
  fs.mkdirSync(localStorageDir, { recursive: true });
  fs.writeFileSync(path.join(originDir, "origin"), originBuf);

  const dbPath = path.join(localStorageDir, "localstorage.sqlite3");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA wal_autocheckpoint = 0;");
  db.exec(
    "CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB NOT NULL ON CONFLICT FAIL);",
  );
  const insert = db.prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)");
  for (const [k, v] of Object.entries(entries)) {
    if (typeof v === "string") {
      insert.run(k, encodeUtf16LeBlob(v));
    } else {
      insert.run(k, v);
    }
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

  if (opts?.walEntries) {
    for (const [k, v] of Object.entries(opts.walEntries)) {
      insert.run(k, encodeUtf16LeBlob(v));
    }
  }

  if (opts?.keepWalOpen) {
    return { dbPath, localStorageDir, db };
  }
  db.close();
  return { dbPath, localStorageDir };
}

const TAURI_ORIGIN_BUF = encodeClientOrigin({
  protocol: "tauri",
  host: "localhost",
  port: null,
});

describe("legacy-state: importLegacyWebState & markLegacyStateImported", () => {
  it("imports allowlisted keys from macOS WKWebView unified storage without modifying source files", async () => {
    const homeDir = makeTempDir("mira-legacy-home-");
    const userDataDir = makeTempDir("mira-legacy-ud-");
    const bundleId = "dev.mira.desktop";
    const settingsJson = JSON.stringify({
      theme: "dark",
      sidebarWidth: 280,
      language: "zh-CN",
    });
    const draftsJson = JSON.stringify({
      "sess-1": { text: "Finish migration", updatedAt: 1735180000000 },
    });

    const { dbPath, localStorageDir } = setupMacUnifiedDb(
      homeDir,
      bundleId,
      "origin-hash-a",
      TAURI_ORIGIN_BUF,
      {
        "mira.desktop.settings.v1": settingsJson,
        "mira.composerDrafts.v1": draftsJson,
        "mira.lastActiveSessionId": "sess-1",
        "mira.sidebar.pinnedCollapsed": "1",
        "mira.secretary.workbenchOpen": "0",
        "mira.secretary.recentOpen": "1",
        "mira.issueBoard.createProvider": "github",
        "mira.desktop.perf.pos.v1": JSON.stringify({ right: 24, bottom: 16 }),
        "mira.modelPicker.stars": JSON.stringify(["anthropic/claude-sonnet"]),
        "mira.modelPicker.reasoningLevels": JSON.stringify({ "anthropic/claude-sonnet": "high" }),
        "mira.modelPicker.stars.coreSynced": "1",
        "mira.projects.v1": JSON.stringify({ projects: [], activeProjectId: null }),
        // Non-allowlisted keys must be dropped
        "mira.desktop.perf.v1": JSON.stringify({ enabled: true, intervalMs: 500 }),
        "mira.updateRelaunch": JSON.stringify({ version: "0.1.7", at: Date.now() }),
        "mira.updateRelaunchComposer": JSON.stringify({ attachments: [], references: [] }),
        "thirdparty.secret": "must-not-leak",
      },
    );

    const beforeFiles = fs.readdirSync(localStorageDir).sort();
    const beforeHash = sha256File(dbPath);
    const logs: string[] = [];

    const result = await importLegacyWebState({
      bundleId,
      userDataDir,
      homeDir,
      platform: "darwin",
      log: (reason) => logs.push(reason),
    });

    expect(result).not.toBeNull();
    expect(Object.keys(result!).sort()).toEqual([...LEGACY_STATE_ALLOWLIST].sort());
    expect(result!["mira.desktop.settings.v1"]).toBe(settingsJson);
    expect(result!["mira.composerDrafts.v1"]).toBe(draftsJson);
    expect(result!["mira.lastActiveSessionId"]).toBe("sess-1");
    expect("mira.desktop.perf.v1" in result!).toBe(false);
    expect("mira.updateRelaunch" in result!).toBe(false);
    expect("mira.updateRelaunchComposer" in result!).toBe(false);
    expect("thirdparty.secret" in result!).toBe(false);

    // Source files stay untouched and logs contain no value content.
    expect(fs.readdirSync(localStorageDir).sort()).toEqual(beforeFiles);
    expect(sha256File(dbPath)).toBe(beforeHash);
    expect(logs.join("\n")).not.toContain("must-not-leak");
    expect(logs.join("\n")).not.toContain("Finish migration");
    expect(fs.existsSync(path.join(userDataDir, LEGACY_STATE_MARKER_FILE_NAME))).toBe(false);
  });

  it("decodes Chinese, emoji surrogate pairs, ZWJ sequences, empty string, and leading BOM", async () => {
    const homeDir = makeTempDir("mira-legacy-utf16-");
    const userDataDir = makeTempDir("mira-legacy-ud-");
    const draftWithEmoji = "\uFEFF草稿内容：修复打包 🚀👨‍👩‍👧‍👦🎉 こんにちは";
    const projectJson = JSON.stringify({ name: "中文项目 ✨", empty: "" });

    setupMacUnifiedDb(homeDir, "dev.mira.desktop", "origin-utf16", TAURI_ORIGIN_BUF, {
      "mira.composerDrafts.v1": draftWithEmoji,
      "mira.projects.v1": projectJson,
      "mira.lastActiveSessionId": "",
    });

    const result = await importLegacyWebState({
      bundleId: "dev.mira.desktop",
      userDataDir,
      homeDir,
      platform: "darwin",
      log: () => {},
    });

    expect(result).toEqual({
      "mira.composerDrafts.v1": draftWithEmoji,
      "mira.projects.v1": projectJson,
      "mira.lastActiveSessionId": "",
    });
  });

  it("reads committed rows that exist only in the -wal file", async () => {
    const homeDir = makeTempDir("mira-legacy-wal-");
    const userDataDir = makeTempDir("mira-legacy-ud-");
    const walDraft = JSON.stringify({
      "sess-wal": { text: "只在 WAL 里的草稿 🔥", updatedAt: 1735180123456 },
    });

    const setup = setupMacUnifiedDb(
      homeDir,
      "dev.mira.desktop",
      "origin-wal",
      TAURI_ORIGIN_BUF,
      { "mira.lastActiveSessionId": "committed-main" },
      { keepWalOpen: true, walEntries: { "mira.composerDrafts.v1": walDraft } },
    );

    try {
      expect(fs.existsSync(`${setup.dbPath}-wal`)).toBe(true);
      expect(fs.statSync(`${setup.dbPath}-wal`).size).toBeGreaterThan(0);

      // Verify the main DB file alone does NOT contain the WAL-only row.
      const isolatedDir = makeTempDir("mira-legacy-main-only-");
      const mainOnlyPath = path.join(isolatedDir, "main-only.sqlite3");
      fs.copyFileSync(setup.dbPath, mainOnlyPath);
      const mainOnlyDb = new DatabaseSync(mainOnlyPath);
      try {
        const row = mainOnlyDb
          .prepare("SELECT value FROM ItemTable WHERE key = ?")
          .get("mira.composerDrafts.v1");
        expect(row).toBeUndefined();
      } finally {
        mainOnlyDb.close();
      }

      const mainHashBefore = sha256File(setup.dbPath);
      const walHashBefore = sha256File(`${setup.dbPath}-wal`);

      const result = await importLegacyWebState({
        bundleId: "dev.mira.desktop",
        userDataDir,
        homeDir,
        platform: "darwin",
        log: () => {},
      });

      expect(result).toEqual({
        "mira.lastActiveSessionId": "committed-main",
        "mira.composerDrafts.v1": walDraft,
      });
      expect(sha256File(setup.dbPath)).toBe(mainHashBefore);
      expect(sha256File(`${setup.dbPath}-wal`)).toBe(walHashBefore);
    } finally {
      setup.db?.close();
    }
  });

  it("ignores non-tauri origins such as embedded iframe previews", async () => {
    const homeDir = makeTempDir("mira-legacy-origin-");
    const userDataDir = makeTempDir("mira-legacy-ud-");

    setupMacUnifiedDb(
      homeDir,
      "dev.mira.desktop",
      "hash-iframe",
      encodeClientOrigin(
        { protocol: "tauri", host: "localhost", port: null },
        { protocol: "http", host: "127.0.0.1", port: 43210 },
      ),
      { "mira.lastActiveSessionId": "wrong-iframe-session" },
    );
    setupMacUnifiedDb(homeDir, "dev.mira.desktop", "hash-app", TAURI_ORIGIN_BUF, {
      "mira.lastActiveSessionId": "right-app-session",
    });

    const result = await importLegacyWebState({
      bundleId: "dev.mira.desktop",
      userDataDir,
      homeDir,
      platform: "darwin",
      log: () => {},
    });

    expect(result).toEqual({ "mira.lastActiveSessionId": "right-app-session" });
  });

  it("returns null and logs a content-free reason for corrupt sqlite files", async () => {
    const homeDir = makeTempDir("mira-legacy-corrupt-");
    const userDataDir = makeTempDir("mira-legacy-ud-");
    const originDir = path.join(
      homeDir,
      "Library",
      "WebKit",
      "dev.mira.desktop",
      "WebsiteData",
      "Default",
      "hash-corrupt",
      "hash-corrupt",
    );
    const localStorageDir = path.join(originDir, "LocalStorage");
    fs.mkdirSync(localStorageDir, { recursive: true });
    fs.writeFileSync(path.join(originDir, "origin"), TAURI_ORIGIN_BUF);
    fs.writeFileSync(
      path.join(localStorageDir, "localstorage.sqlite3"),
      Buffer.from("not-a-sqlite-database-secret-payload"),
    );

    const logs: string[] = [];
    const result = await importLegacyWebState({
      bundleId: "dev.mira.desktop",
      userDataDir,
      homeDir,
      platform: "darwin",
      log: (reason) => logs.push(reason),
    });

    expect(result).toBeNull();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join("\n")).not.toContain("secret-payload");
    expect(fs.existsSync(path.join(userDataDir, LEGACY_STATE_MARKER_FILE_NAME))).toBe(false);
  });

  it("returns null for unrecognized origin format, schema, or odd-length UTF-16LE value", async () => {
    // 1. Unrecognized origin file format (trailing byte)
    const homeOrigin = makeTempDir("mira-legacy-bad-origin-");
    const udOrigin = makeTempDir("mira-legacy-ud-");
    setupMacUnifiedDb(
      homeOrigin,
      "dev.mira.desktop",
      "hash-bad-origin",
      Buffer.concat([TAURI_ORIGIN_BUF, Buffer.from([0x99])]),
      { "mira.lastActiveSessionId": "s1" },
    );
    const originLogs: string[] = [];
    expect(
      await importLegacyWebState({
        bundleId: "dev.mira.desktop",
        userDataDir: udOrigin,
        homeDir: homeOrigin,
        platform: "darwin",
        log: (r) => originLogs.push(r),
      }),
    ).toBeNull();
    expect(originLogs.join("\n")).toContain("unrecognized-origin-format");

    // 2. Unrecognized DB schema (missing ItemTable)
    const homeSchema = makeTempDir("mira-legacy-bad-schema-");
    const udSchema = makeTempDir("mira-legacy-ud-");
    const schemaOriginDir = path.join(
      homeSchema,
      "Library",
      "WebKit",
      "dev.mira.desktop",
      "WebsiteData",
      "Default",
      "hash-bad-schema",
      "hash-bad-schema",
    );
    fs.mkdirSync(path.join(schemaOriginDir, "LocalStorage"), { recursive: true });
    fs.writeFileSync(path.join(schemaOriginDir, "origin"), TAURI_ORIGIN_BUF);
    const badDb = new DatabaseSync(
      path.join(schemaOriginDir, "LocalStorage", "localstorage.sqlite3"),
    );
    badDb.exec("CREATE TABLE StorageV2 (k TEXT, v BLOB);");
    badDb.close();
    const schemaLogs: string[] = [];
    expect(
      await importLegacyWebState({
        bundleId: "dev.mira.desktop",
        userDataDir: udSchema,
        homeDir: homeSchema,
        platform: "darwin",
        log: (r) => schemaLogs.push(r),
      }),
    ).toBeNull();
    expect(schemaLogs.join("\n")).toContain("unrecognized-schema-missing-ItemTable");

    // 3. Odd-length UTF-16LE BLOB on allowlisted key
    const homeOdd = makeTempDir("mira-legacy-odd-");
    const udOdd = makeTempDir("mira-legacy-ud-");
    setupMacUnifiedDb(homeOdd, "dev.mira.desktop", "hash-odd", TAURI_ORIGIN_BUF, {
      "mira.lastActiveSessionId": Buffer.from([0x41, 0x00, 0x42]),
    });
    const oddLogs: string[] = [];
    expect(
      await importLegacyWebState({
        bundleId: "dev.mira.desktop",
        userDataDir: udOdd,
        homeDir: homeOdd,
        platform: "darwin",
        log: (r) => oddLogs.push(r),
      }),
    ).toBeNull();
    expect(oddLogs.join("\n")).toContain("unrecognized-value-encoding-odd-length");
  });

  it("returns null once marked imported and stores no user content in the marker", async () => {
    const homeDir = makeTempDir("mira-legacy-repeat-");
    const userDataDir = makeTempDir("mira-legacy-ud-");
    setupMacUnifiedDb(homeDir, "dev.mira.desktop", "hash-repeat", TAURI_ORIGIN_BUF, {
      "mira.lastActiveSessionId": "session-secret-id",
    });

    const first = await importLegacyWebState({
      bundleId: "dev.mira.desktop",
      userDataDir,
      homeDir,
      platform: "darwin",
      log: () => {},
    });
    expect(first).toEqual({ "mira.lastActiveSessionId": "session-secret-id" });

    await markLegacyStateImported(userDataDir);
    const markerContent = fs.readFileSync(
      path.join(userDataDir, LEGACY_STATE_MARKER_FILE_NAME),
      "utf8",
    );
    expect(markerContent).not.toContain("session-secret-id");

    const second = await importLegacyWebState({
      bundleId: "dev.mira.desktop",
      userDataDir,
      homeDir,
      platform: "darwin",
      log: () => {},
    });
    expect(second).toBeNull();
  });

  it("returns null when only non-allowlisted keys exist", async () => {
    const homeDir = makeTempDir("mira-legacy-none-");
    const userDataDir = makeTempDir("mira-legacy-ud-");
    setupMacUnifiedDb(homeDir, "dev.mira.desktop", "hash-none", TAURI_ORIGIN_BUF, {
      "mira.updateRelaunch": JSON.stringify({ version: "0.1.7", at: 1 }),
      "mira.desktop.perf.v1": JSON.stringify({ enabled: true, intervalMs: 1000 }),
      "unrelated.key": "hello",
    });

    const logs: string[] = [];
    const result = await importLegacyWebState({
      bundleId: "dev.mira.desktop",
      userDataDir,
      homeDir,
      platform: "darwin",
      log: (r) => logs.push(r),
    });

    expect(result).toBeNull();
    expect(logs.join("\n")).toContain("no-allowlisted-keys");
  });

  it("supports legacy macOS flat file and Linux XDG WebKitGTK localstorage path", async () => {
    // Legacy macOS flat file
    const macHome = makeTempDir("mira-legacy-mac-flat-");
    const macUd = makeTempDir("mira-legacy-ud-");
    const macFlatDir = path.join(
      macHome,
      "Library",
      "WebKit",
      "dev.mira.desktop",
      "WebsiteData",
      "LocalStorage",
    );
    fs.mkdirSync(macFlatDir, { recursive: true });
    const macDb = new DatabaseSync(path.join(macFlatDir, "tauri_localhost_0.localstorage"));
    macDb.exec("CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB NOT NULL);");
    macDb
      .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
      .run("mira.lastActiveSessionId", encodeUtf16LeBlob("mac-flat-sess"));
    macDb.close();

    expect(
      await importLegacyWebState({
        bundleId: "dev.mira.desktop",
        userDataDir: macUd,
        homeDir: macHome,
        platform: "darwin",
        log: () => {},
      }),
    ).toEqual({ "mira.lastActiveSessionId": "mac-flat-sess" });

    // Linux XDG_DATA_HOME
    const xdgHome = makeTempDir("mira-legacy-xdg-");
    const linuxUd = makeTempDir("mira-legacy-ud-");
    const linuxDir = path.join(xdgHome, "dev.mira.desktop", "localstorage");
    fs.mkdirSync(linuxDir, { recursive: true });
    const linuxDb = new DatabaseSync(path.join(linuxDir, "tauri_localhost_0.localstorage"));
    linuxDb.exec("CREATE TABLE ItemTable (key TEXT UNIQUE, value BLOB NOT NULL);");
    linuxDb
      .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
      .run("mira.sidebar.pinnedCollapsed", encodeUtf16LeBlob("1"));
    linuxDb.close();

    expect(
      await importLegacyWebState({
        bundleId: "dev.mira.desktop",
        userDataDir: linuxUd,
        homeDir: makeTempDir("mira-legacy-linux-home-"),
        platform: "linux",
        xdgDataHome: xdgHome,
        log: () => {},
      }),
    ).toEqual({ "mira.sidebar.pinnedCollapsed": "1" });
  });

  it("returns null on Windows and when legacy data is missing", async () => {
    const homeDir = makeTempDir("mira-legacy-empty-");
    const userDataDir = makeTempDir("mira-legacy-ud-");

    const missingLogs: string[] = [];
    expect(
      await importLegacyWebState({
        bundleId: "dev.mira.desktop",
        userDataDir,
        homeDir,
        platform: "darwin",
        log: (r) => missingLogs.push(r),
      }),
    ).toBeNull();
    expect(missingLogs.join("\n")).toContain("legacy-storage-missing");

    const winLogs: string[] = [];
    expect(
      await importLegacyWebState({
        bundleId: "dev.mira.desktop",
        userDataDir,
        homeDir,
        platform: "win32",
        log: (r) => winLogs.push(r),
      }),
    ).toBeNull();
    expect(winLogs.join("\n")).toContain("webview2-leveldb-unsupported");
  });

  it("returns null when source database cannot be read due to permissions", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    const homeDir = makeTempDir("mira-legacy-perm-");
    const userDataDir = makeTempDir("mira-legacy-ud-");
    const { dbPath } = setupMacUnifiedDb(
      homeDir,
      "dev.mira.desktop",
      "hash-perm",
      TAURI_ORIGIN_BUF,
      { "mira.lastActiveSessionId": "locked-sess" },
    );

    fs.chmodSync(dbPath, 0o000);
    try {
      const logs: string[] = [];
      const result = await importLegacyWebState({
        bundleId: "dev.mira.desktop",
        userDataDir,
        homeDir,
        platform: "darwin",
        log: (r) => logs.push(r),
      });
      expect(result).toBeNull();
      expect(logs.join("\n")).toContain("db-copy-failed");
      expect(fs.existsSync(path.join(userDataDir, LEGACY_STATE_MARKER_FILE_NAME))).toBe(false);
    } finally {
      fs.chmodSync(dbPath, 0o600);
    }
  });
});
