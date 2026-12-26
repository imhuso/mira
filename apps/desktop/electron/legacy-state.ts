import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";

/** Marker file written into Electron `userData` once migration completes. */
export const LEGACY_STATE_MARKER_FILE_NAME = "legacy-web-state-imported.json";

/**
 * Explicit allowlist of `localStorage` keys migrated from Tauri 2 to Electron.
 *
 * Audited against `apps/desktop/src`:
 * - Migrated (12 keys — drafts, local UI preferences, and startup/sync flags):
 *   - `mira.desktop.settings.v1` (`src/lib/settings-storage-key.ts`, `settings-store.ts`, `i18n/index.ts`)
 *   - `mira.projects.v1` (`src/store/projects-store.ts`)
 *   - `mira.lastActiveSessionId` (`src/lib/session-drafts.ts`)
 *   - `mira.composerDrafts.v1` (`src/lib/session-drafts.ts`)
 *   - `mira.modelPicker.stars` (`src/components/models/picker/storage.ts`)
 *   - `mira.modelPicker.reasoningLevels` (`src/components/models/picker/storage.ts`)
 *   - `mira.modelPicker.stars.coreSynced` (`src/components/models/picker/storage.ts`)
 *   - `mira.secretary.workbenchOpen` (`src/store/secretary-store.ts`)
 *   - `mira.secretary.recentOpen` (`src/components/SecretaryWorkbenchPanel.tsx`)
 *   - `mira.sidebar.pinnedCollapsed` (`src/lib/pinned-section-pref.ts`)
 *   - `mira.issueBoard.createProvider` (`src/store/issue-board-store.ts`)
 *   - `mira.desktop.perf.pos.v1` (`src/components/PerfHud.tsx`)
 *
 * - Intentionally excluded (3 keys — transient / Core-owned caches or one-shot relaunch state):
 *   - `mira.desktop.perf.v1` (`src/store/perf-store.ts`): cache of Core `perf.get`
 *   - `mira.updateRelaunch` (`src/lib/update-relaunch.ts`): 2-minute one-shot update restart marker
 *   - `mira.updateRelaunchComposer` (`src/lib/update-relaunch.ts`): one-shot update restart attachments
 */
export const LEGACY_STATE_ALLOWLIST = [
  "mira.desktop.settings.v1",
  "mira.projects.v1",
  "mira.lastActiveSessionId",
  "mira.composerDrafts.v1",
  "mira.modelPicker.stars",
  "mira.modelPicker.reasoningLevels",
  "mira.modelPicker.stars.coreSynced",
  "mira.secretary.workbenchOpen",
  "mira.secretary.recentOpen",
  "mira.sidebar.pinnedCollapsed",
  "mira.issueBoard.createProvider",
  "mira.desktop.perf.pos.v1",
] as const;

const ALLOWLIST_SET: ReadonlySet<string> = new Set<string>(LEGACY_STATE_ALLOWLIST);
const ALLOWLIST_SQL_PLACEHOLDERS = LEGACY_STATE_ALLOWLIST.map(() => "?").join(", ");
const MAX_ORIGIN_FILE_BYTES = 4096;
const TAURI_ORIGIN_PROTOCOL = "tauri";
const TAURI_ORIGIN_HOST = "localhost";
const LEGACY_FLAT_DB_FILE_NAME = "tauri_localhost_0.localstorage";
const UNIFIED_DB_FILE_NAME = "localstorage.sqlite3";

export interface ImportLegacyWebStateOptions {
  readonly bundleId: string;
  readonly userDataDir: string;
  readonly homeDir: string;
  readonly platform?: NodeJS.Platform;
  readonly xdgDataHome?: string;
  readonly log?: (reason: string) => void;
}

interface ParsedOrigin {
  readonly protocol: string;
  readonly host: string;
  readonly port: number | null;
}

interface ParsedClientOrigin {
  readonly topOrigin: ParsedOrigin;
  readonly clientOrigin: ParsedOrigin;
}

interface Cursor {
  readonly buf: Buffer;
  offset: number;
}

type SqliteModule = {
  readonly DatabaseSync: typeof DatabaseSyncType;
};

function defaultLog(reason: string): void {
  console.info(`[mira:legacy-state] ${reason}`);
}

function getErrorCode(err: unknown): string {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; errcode?: unknown };
    if (typeof rec.errcode === "number") {
      return `sqlite_${rec.errcode}`;
    }
    if (typeof rec.code === "string" && /^[A-Za-z0-9_]+$/.test(rec.code)) {
      return rec.code;
    }
  }
  return "unknown";
}

function isValidBundleId(bundleId: string): boolean {
  return (
    bundleId.length > 0 &&
    bundleId !== "." &&
    bundleId !== ".." &&
    !bundleId.includes("/") &&
    !bundleId.includes("\\") &&
    !bundleId.includes("\0")
  );
}

function readUInt32LE(cursor: Cursor): number | null {
  if (cursor.offset + 4 > cursor.buf.length) {
    return null;
  }
  const value = cursor.buf.readUInt32LE(cursor.offset);
  cursor.offset += 4;
  return value;
}

function readUInt16LE(cursor: Cursor): number | null {
  if (cursor.offset + 2 > cursor.buf.length) {
    return null;
  }
  const value = cursor.buf.readUInt16LE(cursor.offset);
  cursor.offset += 2;
  return value;
}

function readUInt8(cursor: Cursor): number | null {
  if (cursor.offset + 1 > cursor.buf.length) {
    return null;
  }
  const value = cursor.buf.readUInt8(cursor.offset);
  cursor.offset += 1;
  return value;
}

/**
 * Decodes a string encoded with `WTF::Persistence::Coder<WTF::String>`:
 * `uint32_t length` (`0xFFFFFFFF` = null), `uint8_t is8Bit`, then Latin-1 or UTF-16LE bytes.
 */
function readPersistenceString(cursor: Cursor): string | null {
  const length = readUInt32LE(cursor);
  if (length === null || length === 0xffffffff) {
    return null;
  }
  const is8Bit = readUInt8(cursor);
  if (is8Bit !== 0 && is8Bit !== 1) {
    return null;
  }
  const byteLength = is8Bit === 1 ? length : length * 2;
  if (byteLength < 0 || cursor.offset + byteLength > cursor.buf.length) {
    return null;
  }
  const slice = cursor.buf.subarray(cursor.offset, cursor.offset + byteLength);
  cursor.offset += byteLength;
  return slice.toString(is8Bit === 1 ? "latin1" : "utf16le");
}

function readSecurityOrigin(cursor: Cursor): ParsedOrigin | null {
  const protocol = readPersistenceString(cursor);
  const host = readPersistenceString(cursor);
  const hasPort = readUInt8(cursor);
  if (protocol === null || host === null || (hasPort !== 0 && hasPort !== 1)) {
    return null;
  }
  let port: number | null = null;
  if (hasPort === 1) {
    port = readUInt16LE(cursor);
    if (port === null) {
      return null;
    }
  }
  return { protocol, host, port };
}

function decodeClientOrigin(buf: Buffer): ParsedClientOrigin | null {
  if (buf.length === 0 || buf.length > MAX_ORIGIN_FILE_BYTES) {
    return null;
  }
  const cursor: Cursor = { buf, offset: 0 };
  const topOrigin = readSecurityOrigin(cursor);
  const clientOrigin = readSecurityOrigin(cursor);
  if (!topOrigin || !clientOrigin || cursor.offset !== buf.length) {
    return null;
  }
  return { topOrigin, clientOrigin };
}

function isTauriOrigin(origin: ParsedOrigin): boolean {
  return (
    origin.protocol.toLowerCase() === TAURI_ORIGIN_PROTOCOL &&
    origin.host.toLowerCase() === TAURI_ORIGIN_HOST &&
    origin.port === null
  );
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

async function markerExists(userDataDir: string): Promise<boolean> {
  return await isRegularFile(path.join(userDataDir, LEGACY_STATE_MARKER_FILE_NAME));
}

async function readDirEntries(dirPath: string): Promise<string[] | null> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return null;
  }
}

type LocateResult =
  | { readonly kind: "found"; readonly dbPath: string }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly reason: string };

/**
 * Searches modern WebKit unified origin storage (`<defaultDir>/<topHash>/<clientHash>/`)
 * for the unpartitioned `tauri://localhost` `LocalStorage/localstorage.sqlite3`.
 */
async function findUnifiedStorageDb(defaultDir: string): Promise<LocateResult> {
  const topDirs = await readDirEntries(defaultDir);
  if (!topDirs) {
    return { kind: "missing" };
  }

  let sawUnrecognizedOrigin = false;
  let sawUnrecognizedSize = 0;

  for (const topName of topDirs) {
    const topPath = path.join(defaultDir, topName);
    const clientDirs = await readDirEntries(topPath);
    if (!clientDirs) {
      continue;
    }
    for (const clientName of clientDirs) {
      const clientPath = path.join(topPath, clientName);
      const originPath = path.join(clientPath, "origin");
      let originBuf: Buffer;
      try {
        const st = await fs.stat(originPath);
        if (!st.isFile()) {
          continue;
        }
        if (st.size > MAX_ORIGIN_FILE_BYTES) {
          sawUnrecognizedOrigin = true;
          sawUnrecognizedSize = st.size;
          continue;
        }
        originBuf = await fs.readFile(originPath);
      } catch (err) {
        const code = getErrorCode(err);
        if (code === "ENOENT" || code === "ENOTDIR") {
          continue;
        }
        return { kind: "error", reason: `origin-read-failed code=${code}` };
      }

      const parsed = decodeClientOrigin(originBuf);
      if (!parsed) {
        sawUnrecognizedOrigin = true;
        sawUnrecognizedSize = originBuf.length;
        continue;
      }

      if (!isTauriOrigin(parsed.topOrigin) || !isTauriOrigin(parsed.clientOrigin)) {
        continue;
      }

      const dbPath = path.join(clientPath, "LocalStorage", UNIFIED_DB_FILE_NAME);
      if (await isRegularFile(dbPath)) {
        return { kind: "found", dbPath };
      }
    }
  }

  if (sawUnrecognizedOrigin) {
    return {
      kind: "error",
      reason: `unrecognized-origin-format size=${sawUnrecognizedSize}`,
    };
  }
  return { kind: "missing" };
}

async function locateLegacyDb(
  platform: NodeJS.Platform,
  homeDir: string,
  bundleId: string,
  xdgDataHome?: string,
): Promise<LocateResult> {
  if (platform === "darwin") {
    const websiteDataDir = path.join(homeDir, "Library", "WebKit", bundleId, "WebsiteData");
    const unified = await findUnifiedStorageDb(path.join(websiteDataDir, "Default"));
    if (unified.kind !== "missing") {
      return unified;
    }
    const legacyFlat = path.join(websiteDataDir, "LocalStorage", LEGACY_FLAT_DB_FILE_NAME);
    if (await isRegularFile(legacyFlat)) {
      return { kind: "found", dbPath: legacyFlat };
    }
    return { kind: "missing" };
  }

  if (platform === "linux") {
    const baseDataDir =
      xdgDataHome && path.isAbsolute(xdgDataHome)
        ? xdgDataHome
        : path.join(homeDir, ".local", "share");
    const appDataDir = path.join(baseDataDir, bundleId);
    const classicFlat = path.join(appDataDir, "localstorage", LEGACY_FLAT_DB_FILE_NAME);
    if (await isRegularFile(classicFlat)) {
      return { kind: "found", dbPath: classicFlat };
    }
    const unifiedCandidates = [
      path.join(appDataDir, "WebsiteData", "Default"),
      path.join(appDataDir, "Default"),
    ];
    for (const candidate of unifiedCandidates) {
      const unified = await findUnifiedStorageDb(candidate);
      if (unified.kind !== "missing") {
        return unified;
      }
    }
    return { kind: "missing" };
  }

  if (platform === "win32") {
    return { kind: "error", reason: "webview2-leveldb-unsupported" };
  }

  return { kind: "error", reason: `unsupported-platform platform=${platform}` };
}

async function copySqliteWithSidecars(
  sourceDbPath: string,
  tempDir: string,
): Promise<
  | { readonly ok: true; readonly tempDbPath: string }
  | { readonly ok: false; readonly reason: string }
> {
  const tempDbPath = path.join(tempDir, path.basename(sourceDbPath));
  try {
    await fs.copyFile(sourceDbPath, tempDbPath);
    await fs.chmod(tempDbPath, 0o600);
  } catch (err) {
    return { ok: false, reason: `db-copy-failed code=${getErrorCode(err)}` };
  }

  for (const suffix of ["-wal", "-shm"] as const) {
    const sidecarSrc = `${sourceDbPath}${suffix}`;
    let st: Awaited<ReturnType<typeof fs.stat>>;
    try {
      st = await fs.stat(sidecarSrc);
    } catch (err) {
      const code = getErrorCode(err);
      if (code === "ENOENT") {
        continue;
      }
      return { ok: false, reason: `sidecar-stat-failed suffix=${suffix} code=${code}` };
    }
    if (!st.isFile()) {
      continue;
    }
    const sidecarDst = `${tempDbPath}${suffix}`;
    try {
      await fs.copyFile(sidecarSrc, sidecarDst);
      await fs.chmod(sidecarDst, 0o600);
    } catch (err) {
      return {
        ok: false,
        reason: `sidecar-copy-failed suffix=${suffix} code=${getErrorCode(err)}`,
      };
    }
  }

  return { ok: true, tempDbPath };
}

async function loadNodeSqlite(): Promise<SqliteModule | null> {
  try {
    return (await import("node:sqlite")) as SqliteModule;
  } catch {
    return null;
  }
}

async function readSqliteLocalStorage(
  sourceDbPath: string,
  log: (reason: string) => void,
): Promise<Record<string, string> | null> {
  const sqlite = await loadNodeSqlite();
  if (!sqlite || typeof sqlite.DatabaseSync !== "function") {
    log("skipped: node-sqlite-unavailable");
    return null;
  }

  let tempDir: string;
  try {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mira-legacy-state-"));
  } catch (err) {
    log(`skipped: tempdir-create-failed code=${getErrorCode(err)}`);
    return null;
  }

  try {
    const copied = await copySqliteWithSidecars(sourceDbPath, tempDir);
    if (!copied.ok) {
      log(`skipped: ${copied.reason}`);
      return null;
    }

    let db: DatabaseSyncType | null = null;
    try {
      // Open the disposable temp copy read-write (without issuing writes) so SQLite
      // can replay `-wal` frames even if `-shm` was missing or read-only at the source.
      db = new sqlite.DatabaseSync(copied.tempDbPath);

      const checkRow = db.prepare("PRAGMA quick_check(1)").get() as
        | Record<string, unknown>
        | undefined;
      const checkValue = checkRow ? Object.values(checkRow)[0] : undefined;
      if (checkValue !== "ok") {
        log("skipped: sqlite-integrity-check-failed");
        return null;
      }

      const tableRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ItemTable'")
        .get() as { name?: unknown } | undefined;
      if (tableRow?.name !== "ItemTable") {
        log("skipped: unrecognized-schema-missing-ItemTable");
        return null;
      }

      const columns = db.prepare("PRAGMA table_info('ItemTable')").all() as Array<{
        name?: unknown;
      }>;
      const colNames = new Set(
        columns.map((col) => (typeof col.name === "string" ? col.name : "")),
      );
      if (!colNames.has("key") || !colNames.has("value")) {
        log("skipped: unrecognized-schema-missing-columns");
        return null;
      }

      const stmt = db.prepare(
        `SELECT key, value FROM ItemTable WHERE key IN (${ALLOWLIST_SQL_PLACEHOLDERS})`,
      );
      const rows = stmt.all(...LEGACY_STATE_ALLOWLIST) as Array<{
        key?: unknown;
        value?: unknown;
      }>;

      const imported: Record<string, string> = {};
      for (const row of rows) {
        if (typeof row.key !== "string" || !ALLOWLIST_SET.has(row.key)) {
          continue;
        }
        const rawValue = row.value;
        if (rawValue instanceof Uint8Array) {
          if (rawValue.byteLength % 2 !== 0) {
            log("skipped: unrecognized-value-encoding-odd-length");
            return null;
          }
          // Zero-copy view; preserves exact UTF-16LE code units including leading U+FEFF.
          imported[row.key] = Buffer.from(
            rawValue.buffer,
            rawValue.byteOffset,
            rawValue.byteLength,
          ).toString("utf16le");
        } else if (typeof rawValue === "string") {
          imported[row.key] = rawValue;
        } else {
          log("skipped: unrecognized-value-type");
          return null;
        }
      }

      if (Object.keys(imported).length === 0) {
        log("skipped: no-allowlisted-keys");
        return null;
      }

      log(`imported keys=${Object.keys(imported).length}`);
      return imported;
    } catch (err) {
      log(`skipped: sqlite-read-failed code=${getErrorCode(err)}`);
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error on disposable temp handle.
      }
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Reads allowlisted `localStorage` entries from a legacy Tauri 2 WebView profile
 * without modifying the source files. Returns `null` when already imported,
 * missing, unreadable, locked, corrupt, or in an unrecognized format/platform.
 */
export async function importLegacyWebState(
  opts: ImportLegacyWebStateOptions,
): Promise<Record<string, string> | null> {
  const log = opts.log ?? defaultLog;
  if (!isValidBundleId(opts.bundleId) || !opts.userDataDir || !opts.homeDir) {
    log("skipped: invalid-options");
    return null;
  }

  if (await markerExists(opts.userDataDir)) {
    return null;
  }

  const platform = opts.platform ?? process.platform;
  const xdgDataHome = opts.xdgDataHome ?? process.env.XDG_DATA_HOME;
  const located = await locateLegacyDb(platform, opts.homeDir, opts.bundleId, xdgDataHome);
  if (located.kind === "missing") {
    log(`skipped: legacy-storage-missing platform=${platform}`);
    return null;
  }
  if (located.kind === "error") {
    log(`skipped: ${located.reason}`);
    return null;
  }

  return await readSqliteLocalStorage(located.dbPath, log);
}

/**
 * Persists the one-time completion marker in Electron `userData` after the
 * renderer has successfully stored the imported entries in `localStorage`.
 */
export async function markLegacyStateImported(userDataDir: string): Promise<void> {
  if (!userDataDir) {
    throw new Error("userDataDir is required");
  }
  await fs.mkdir(userDataDir, { recursive: true });
  const markerPath = path.join(userDataDir, LEGACY_STATE_MARKER_FILE_NAME);
  const tmpPath = `${markerPath}.tmp.${process.pid}.${Date.now()}`;
  const payload = `${JSON.stringify({ version: 1, importedAt: new Date().toISOString() })}\n`;
  try {
    await fs.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmpPath, markerPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}
