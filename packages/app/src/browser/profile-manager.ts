import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  BrowserActuationRule,
  BrowserContextKind,
  BrowserHostKind,
  BrowserLeaseConflictPolicy,
  BrowserProfileHostPreference,
  BrowserProfileLeaseView,
  BrowserProfileScope,
  BrowserProfileSnapshotView,
  BrowserProfileView,
} from "@mira/ui-api";
import { parse as parseYaml } from "yaml";
import { AppError } from "../errors.ts";
import { resolveCanonicalProjectRoot, resolveMiraHomeDir } from "../mira-config.ts";
import {
  CdpPipeConnection,
  type CdpConnection,
  createPageTarget,
  resolveHeadedBrowserBinary,
  resolvePreferredBrowserBinary,
} from "./cdp-pipe.ts";
import type { EgressProxy } from "./egress-proxy.ts";

const MAX_NAMED_PROFILE_PROCESSES = 3;
const IDLE_REAP_MS = 5 * 60_000;
/** How long an unused real window stays open; it shows a Dock icon. */
export const WINDOW_IDLE_MS = 60_000;
const DEFAULT_LEASE_WAIT_MS = 60_000;
const DEFAULT_MIGRATION_TIMEOUT_MS = 20_000;

const SQLITE_SIDECARS = ["", "-wal", "-shm", "-journal"] as const;
const MIGRATION_TMP_OWNER_FILE = ".owner.json";
const MIGRATION_TMP_ORPHAN_GRACE_MS = 60_000;

export interface ProfileClearResult {
  readonly embeddedCleared: boolean;
  readonly pendingEmbeddedClear: boolean;
}

/** Persistent profile created on demand for each project. */
export const PROJECT_DEFAULT_PROFILE_NAME = "default";

/** Every named-profile slot is held; `data.profiles` lets clients say which in their own language. */
class ProfileCapacityError extends AppError {
  constructor(limit: number, profiles: readonly string[]) {
    super(
      "BROWSER_PROFILES_BUSY",
      -32000,
      `Maximum concurrent named browser profiles (${limit}) are busy (${profiles.join(", ")}). Close an active tab in one of those profiles and try again.`,
      { profiles },
    );
  }
}

export interface StoredProfileMeta {
  readonly id: string;
  name: string;
  readonly scope: BrowserProfileScope;
  readonly projectPath?: string;
  description?: string;
  startUrl?: string;
  readonly createdAt: number;
  lastUsedAt: number;
  boundOrigins: string[];
  /**
   * `chrome`: runs in the installed browser. Absent on older profiles, which keep
   * the bundled engine: the two encrypt cookies with different keychain entries.
   */
  readonly engine?: "chrome";
  /** Absent defaults to `"auto"` (embedded when the connected host supports persistent contexts). */
  hostPreference?: BrowserProfileHostPreference;
  /** Timestamp when external sign-ins were carried over to the embedded browser. */
  embeddedMigratedAt?: number;
  /** True when one-time migration from external data failed or was unavailable. */
  embeddedMigrationFailed?: boolean;
  /** True when the user needs to sign in again in the embedded browser. */
  signInRequired?: boolean;
}

export interface StoredCookieEntry {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly expires: number;
  readonly session?: boolean;
  readonly hostOnly?: boolean;
  readonly httpOnly: boolean;
  readonly secure: boolean;
  readonly sameSite?: string;
}

export interface StoredOriginStorage {
  readonly origin: string;
  readonly localStorage: Record<string, string>;
  readonly sessionStorage?: Record<string, string>;
}

export interface StoredProfileSnapshot {
  readonly id: string;
  readonly profileId: string;
  readonly profileName: string;
  readonly name: string;
  readonly createdAt: number;
  readonly cookies: readonly StoredCookieEntry[];
  readonly origins: readonly StoredOriginStorage[];
  readonly earliestCookieExpiry?: number;
}

export interface ProjectBrowserYamlConfig {
  readonly defaultProfile?: string;
  readonly evaluate?: boolean;
  readonly rules?: readonly BrowserActuationRule[];
  readonly profiles?: Readonly<
    Record<string, { readonly description?: string; readonly startUrl?: string }>
  >;
}

export function readProjectBrowserYaml(projectCwd?: string): ProjectBrowserYamlConfig {
  if (!projectCwd) return {};
  const root = resolveCanonicalProjectRoot(projectCwd);
  const ymlPath = path.join(root, ".mira", "browser.yml");
  if (!fs.existsSync(ymlPath)) return {};
  try {
    const raw = fs.readFileSync(ymlPath, "utf8");
    const parsed = parseYaml(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const rules: BrowserActuationRule[] = [];
    if (Array.isArray(rec.rules)) {
      for (const item of rec.rules) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const r = item as Record<string, unknown>;
          if (
            typeof r.pattern === "string" &&
            (r.policy === "allow" || r.policy === "ask" || r.policy === "deny")
          ) {
            rules.push({
              pattern: r.pattern.trim(),
              policy: r.policy,
              scope: "project",
            });
          }
        }
      }
    }
    const profiles: Record<string, { description?: string; startUrl?: string }> = {};
    if (rec.profiles && typeof rec.profiles === "object" && !Array.isArray(rec.profiles)) {
      for (const [k, v] of Object.entries(rec.profiles as Record<string, unknown>)) {
        const name = k.trim();
        if (!name) continue;
        const obj = v && typeof v === "object" && !Array.isArray(v)
          ? (v as Record<string, unknown>)
          : {};
        profiles[name] = {
          ...(typeof obj.description === "string" ? { description: obj.description } : {}),
          ...(typeof obj.startUrl === "string" ? { startUrl: obj.startUrl } : {}),
        };
      }
    }
    return {
      ...(typeof rec.defaultProfile === "string"
        ? { defaultProfile: rec.defaultProfile.trim() }
        : {}),
      ...(typeof rec.evaluate === "boolean" ? { evaluate: rec.evaluate } : {}),
      ...(rules.length > 0 ? { rules } : {}),
      ...(Object.keys(profiles).length > 0 ? { profiles } : {}),
    };
  } catch {
    return {};
  }
}

interface ActiveLease {
  readonly leaseId: string;
  readonly profileId: string;
  holderKind: "agent" | "human";
  holderId: string;
  sessionId?: string;
  acquiredAt: number;
  readonly lockFilePath: string;
  /** No agent is driving the profile's open tabs, so another holder may take over. */
  transferable: boolean;
}

export interface RunningProfileProcess {
  readonly profileId: string;
  readonly connection: CdpConnection;
  readonly contextId: string; // EgressProxy context key
  readonly browserContextId?: string;
  readonly embedded: boolean;
  readonly host: BrowserHostKind;
  readonly meta: StoredProfileMeta;
  readonly proxyUrl: string;
  /** Runs in a real window, which shows a Dock icon. */
  readonly headed: boolean;
  /** Set while a process in the other window mode takes over; keeps the lease and proxy. */
  replacing?: Promise<unknown>;
  unsubClose?: () => void;
  storageHydrationScript?: string;
  pendingHydrationOrigins?: readonly string[];
  lastActiveAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface AcquiredBrowserContext {
  readonly contextKey: string;
  readonly connection: CdpConnection;
  readonly browserContextId?: string;
  readonly profileName: string;
  readonly profileId?: string;
  readonly contextKind: BrowserContextKind;
  /** Where this context runs right now (`embedded` desktop host vs `external` browser). */
  readonly host: BrowserHostKind;
  /** Currently runs in a real window. */
  readonly headed?: boolean;
  /** Can be switched to a real window. */
  readonly canOpenWindow?: boolean;
  readonly storageHydrationScript?: string;
  readonly pendingHydrationOrigins?: readonly string[];
  release(): Promise<void>;
}

function sanitizeProfileName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/.test(trimmed)) {
    throw new Error(
      `Invalid profile name "${name}". Use 1-63 letters, digits, hyphens, underscores, or dots.`,
    );
  }
  if (trimmed.toLowerCase() === "ephemeral") {
    throw new Error('"ephemeral" is reserved for temporary non-persistent browser contexts.');
  }
  return trimmed;
}

function tryAcquireCrossProcessFileLock(
  lockFilePath: string,
  ownerMeta: Record<string, unknown>,
): boolean {
  fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFilePath, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, ...ownerMeta }), "utf8");
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
      // Check if existing lock belongs to a dead PID
      try {
        const raw = JSON.parse(fs.readFileSync(lockFilePath, "utf8")) as { pid?: number };
        if (typeof raw.pid === "number" && raw.pid !== process.pid) {
          let alive = false;
          try {
            process.kill(raw.pid, 0);
            alive = true;
          } catch {
            alive = false;
          }
          if (!alive) {
            fs.rmSync(lockFilePath, { force: true });
            continue;
          }
        }
      } catch {
        // Corrupt lock file -> clean up if older than 10s
        try {
          const st = fs.statSync(lockFilePath);
          if (Date.now() - st.mtimeMs > 10_000) {
            fs.rmSync(lockFilePath, { force: true });
            continue;
          }
        } catch {
          // ignore
        }
      }
      return false;
    }
  }
  return false;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Error("Migration aborted.");
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new Error("Migration aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error("Migration aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function copyFileOwnerOnlyAsync(
  src: string,
  dst: string,
  signal: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  const dstDir = path.dirname(dst);
  await fs.promises.mkdir(dstDir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(dstDir, 0o700).catch(() => {});
  throwIfAborted(signal);
  await fs.promises.copyFile(src, dst);
  await fs.promises.chmod(dst, 0o600).catch(() => {});
}

async function copyDirOwnerOnlyAsync(
  srcDir: string,
  dstDir: string,
  signal: AbortSignal,
  skipNames?: ReadonlySet<string>,
): Promise<void> {
  throwIfAborted(signal);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(srcDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  await fs.promises.mkdir(dstDir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(dstDir, 0o700).catch(() => {});
  for (const entry of entries) {
    throwIfAborted(signal);
    if (skipNames?.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(srcPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      await copyDirOwnerOnlyAsync(srcPath, dstPath, signal, skipNames);
    } else if (stat.isFile()) {
      await copyFileOwnerOnlyAsync(srcPath, dstPath, signal);
    }
  }
}

async function copyUserDataForMigrationAsync(
  srcDir: string,
  dstDir: string,
  signal: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  await fs.promises.mkdir(dstDir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(dstDir, 0o700).catch(() => {});

  // Copy Local State (contains os_crypt.encrypted_key on Windows and key metadata).
  const localStateSrc = path.join(srcDir, "Local State");
  try {
    const st = await fs.promises.lstat(localStateSrc);
    if (st.isFile() && !st.isSymbolicLink()) {
      await copyFileOwnerOnlyAsync(localStateSrc, path.join(dstDir, "Local State"), signal);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // Non-fatal on platforms that do not require Local State for decryption.
    }
  }

  // Copy Default/Preferences if present (small file; ensureWebRtcPreferencesLocked updates it).
  const prefsSrc = path.join(srcDir, "Default", "Preferences");
  try {
    const st = await fs.promises.lstat(prefsSrc);
    if (st.isFile() && !st.isSymbolicLink()) {
      await copyFileOwnerOnlyAsync(prefsSrc, path.join(dstDir, "Default", "Preferences"), signal);
    }
  } catch {
    // Optional metadata file.
  }

  // Copy the Cookies database and its SQLite sidecar files (-wal, -shm, -journal).
  // Failing to copy a present cookie database MUST fail migration.
  const cookieCandidates = [
    path.join("Default", "Network", "Cookies"),
    path.join("Default", "Cookies"),
  ];
  let copiedCookiesDb = false;
  for (const rel of cookieCandidates) {
    throwIfAborted(signal);
    const srcBase = path.join(srcDir, rel);
    let baseStat: fs.Stats;
    try {
      baseStat = await fs.promises.lstat(srcBase);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`Failed reading cookie database "${rel}" during migration.`);
    }
    if (baseStat.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlinked cookie database "${rel}" during migration.`);
    }
    if (!baseStat.isFile() || baseStat.size === 0) continue;

    for (const suffix of SQLITE_SIDECARS) {
      const srcFile = `${srcBase}${suffix}`;
      const dstFile = path.join(dstDir, `${rel}${suffix}`);
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(srcFile);
      } catch (err) {
        if (suffix !== "" && (err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw new Error(`Failed reading cookie file "${rel}${suffix}" during migration.`);
      }
      if (st.isSymbolicLink()) {
        if (suffix === "") {
          throw new Error(`Refusing to copy symlinked cookie database "${rel}" during migration.`);
        }
        continue;
      }
      if (!st.isFile()) {
        if (suffix === "") {
          throw new Error(`Cookie database "${rel}" is not a regular file.`);
        }
        continue;
      }
      await copyFileOwnerOnlyAsync(srcFile, dstFile, signal);
    }
    copiedCookiesDb = true;
    break;
  }
  if (!copiedCookiesDb) {
    throw new Error("Cookie database could not be copied during migration.");
  }

  // Copy LevelDB localStorage files asynchronously (skip LOCK so temp Chrome can open it).
  const localStorageSrc = path.join(srcDir, "Default", "Local Storage", "leveldb");
  const localStorageDst = path.join(dstDir, "Default", "Local Storage", "leveldb");
  try {
    const lsStat = await fs.promises.lstat(localStorageSrc);
    if (lsStat.isDirectory() && !lsStat.isSymbolicLink()) {
      await copyDirOwnerOnlyAsync(localStorageSrc, localStorageDst, signal, new Set(["LOCK"]));
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      // localStorage extraction is best-effort when cookies are already copied.
    }
  }
}

function buildMigrationHydrationScript(
  origins: readonly StoredOriginStorage[],
): string | undefined {
  if (origins.length === 0) return undefined;
  const map: Record<
    string,
    { localStorage: Record<string, string>; sessionStorage?: Record<string, string> }
  > = {};
  for (const item of origins) {
    map[item.origin] = {
      localStorage: item.localStorage,
      ...(item.sessionStorage ? { sessionStorage: item.sessionStorage } : {}),
    };
  }
  return `(() => {
    try {
      const data = ${JSON.stringify(map)}[location.origin];
      if (!data) return;
      if (data.localStorage) {
        for (const [k, v] of Object.entries(data.localStorage)) {
          if (localStorage.getItem(k) === null) {
            localStorage.setItem(k, String(v));
          }
        }
      }
      if (data.sessionStorage) {
        for (const [k, v] of Object.entries(data.sessionStorage)) {
          if (sessionStorage.getItem(k) === null) {
            sessionStorage.setItem(k, String(v));
          }
        }
      }
    } catch {}
  })();`;
}

function buildStorageHydrationScript(origins: readonly StoredOriginStorage[]): string | undefined {
  if (origins.length === 0) return undefined;
  const map: Record<
    string,
    { localStorage: Record<string, string>; sessionStorage?: Record<string, string> }
  > = {};
  for (const item of origins) {
    map[item.origin] = {
      localStorage: item.localStorage,
      ...(item.sessionStorage ? { sessionStorage: item.sessionStorage } : {}),
    };
  }
  return `(() => {
    try {
      const data = ${JSON.stringify(map)}[location.origin];
      if (!data) return;
      const flagKey = "__mira_fork_hydrated__";
      if (sessionStorage.getItem(flagKey)) return;
      sessionStorage.setItem(flagKey, "1");
      if (data.localStorage) {
        for (const [k, v] of Object.entries(data.localStorage)) {
          localStorage.setItem(k, String(v));
        }
      }
      if (data.sessionStorage) {
        for (const [k, v] of Object.entries(data.sessionStorage)) {
          sessionStorage.setItem(k, String(v));
        }
      }
    } catch {}
  })();`;
}

interface InFlightProfileStart {
  promise: Promise<RunningProfileProcess>;
  readonly kind: "ensure" | "reattach" | "fallback";
  readonly mode: "embedded" | "external";
  readonly targetHost?: CdpConnection;
  ownerSessionId?: string;
  projectCwd?: string;
  holderKind?: "agent" | "human";
  cancelled: boolean;
  cancelReason?: string;
  readonly abortController: AbortController;
}

export interface ProfileManagerOptions {
  readonly miraHome?: string;
  readonly egressProxy: EgressProxy;
  readonly getBinary?: () => string | undefined;
  readonly getBrowserHost?: () => CdpConnection | null;
  readonly maxNamedProcesses?: number;
  readonly idleReapMs?: number;
  readonly migrationTimeoutMs?: number;
  readonly getViewerCountForProfile?: (profileId: string) => number;
  /** True when the profile still has an open tab under human control. */
  readonly hasHumanControlledTab?: (profileId: string) => boolean;
  /** True when BrowserService keeps an embedded profile lease during host disconnect grace period. */
  readonly shouldHoldProfileOnDisconnect?: (profileId: string) => boolean;
  readonly onProfilesChanged?: () => void;
}

export class ProfileManager {
  private readonly miraHome: string;
  private readonly maxNamedProcesses: number;
  private readonly idleReapMs: number;
  private readonly migrationTimeoutMs: number;
  private readonly leases = new Map<string, ActiveLease>();
  private readonly leaseWaiters = new Map<string, Array<() => void>>();
  private readonly namedProcesses = new Map<string, RunningProfileProcess>();
  private readonly startingProfiles = new Map<string, InFlightProfileStart>();
  private readonly clearingEmbeddedInFlight = new Map<string, Promise<void>>();
  private readonly activeMigrationControllers = new Map<string, AbortController>();
  private readonly activeMigrationCleanups = new Set<Promise<void>>();
  private ephemeralHost: {
    connection: CdpConnection;
    userDataDir: string;
    activeContexts: number;
    idleTimer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private ephemeralHostPromise: Promise<CdpConnection> | null = null;

  constructor(private readonly options: ProfileManagerOptions) {
    this.miraHome = options.miraHome ?? resolveMiraHomeDir();
    this.maxNamedProcesses = options.maxNamedProcesses ?? MAX_NAMED_PROFILE_PROCESSES;
    this.idleReapMs = options.idleReapMs ?? IDLE_REAP_MS;
    this.migrationTimeoutMs = options.migrationTimeoutMs ?? DEFAULT_MIGRATION_TIMEOUT_MS;
    void this.sweepStaleMigrationCopies().catch(() => {});
  }

  private profilesRoot(): string {
    return path.join(this.miraHome, "browser", "profiles");
  }

  private profileExists(profileId: string): boolean {
    return fs.existsSync(path.join(this.profilesRoot(), profileId, "meta.json"));
  }

  private migrationTmpRoot(): string {
    return path.join(this.miraHome, "browser", "migration-tmp");
  }

  private pendingStorageHydrationPath(profileId: string): string {
    return path.join(this.profilesRoot(), profileId, "pending-storage-hydration.json");
  }

  readPendingStorageHydration(profileId: string): Record<string, StoredOriginStorage> {
    const file = this.pendingStorageHydrationPath(profileId);
    if (!fs.existsSync(file)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, StoredOriginStorage> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const entry = v as StoredOriginStorage;
        if (typeof entry.origin !== "string" || !/^https?:\/\//i.test(entry.origin)) continue;
        const ls =
          entry.localStorage && typeof entry.localStorage === "object" ? entry.localStorage : {};
        const ss =
          entry.sessionStorage && typeof entry.sessionStorage === "object"
            ? entry.sessionStorage
            : undefined;
        if (Object.keys(ls).length === 0 && (!ss || Object.keys(ss).length === 0)) continue;
        out[k] = {
          origin: entry.origin,
          localStorage: ls,
          ...(ss && Object.keys(ss).length > 0 ? { sessionStorage: ss } : {}),
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  private writePendingStorageHydration(
    profileId: string,
    map: Record<string, StoredOriginStorage>,
  ): void {
    const file = this.pendingStorageHydrationPath(profileId);
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) return;
    const entries = Object.entries(map);
    if (entries.length === 0) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.chmodSync(dir, 0o700);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // ignore on platforms without chmod
    }
    fs.renameSync(tmp, file);
  }

  private buildPendingHydrationPayload(profileId: string): {
    readonly script?: string;
    readonly origins: readonly string[];
  } {
    const entries = Object.values(this.readPendingStorageHydration(profileId));
    if (entries.length === 0) {
      return { origins: [] };
    }
    return {
      script: buildMigrationHydrationScript(entries),
      origins: entries.map((e) => e.origin),
    };
  }

  markMigrationOriginApplied(
    profileId: string,
    origin: string,
  ): { readonly script?: string; readonly origins: readonly string[] } {
    const map = this.readPendingStorageHydration(profileId);
    if (origin in map) {
      delete map[origin];
      this.writePendingStorageHydration(profileId, map);
    }
    const updated = this.buildPendingHydrationPayload(profileId);
    const proc = this.namedProcesses.get(profileId);
    if (proc) {
      proc.storageHydrationScript = updated.script;
      proc.pendingHydrationOrigins = updated.origins;
    }
    return updated;
  }

  async sweepStaleMigrationCopies(): Promise<number> {
    const root = this.migrationTmpRoot();
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(root, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
      return 0;
    }
    await fs.promises.chmod(root, 0o700).catch(() => {});
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const entryPath = path.join(root, entry.name);
      const ownerPath = path.join(entryPath, MIGRATION_TMP_OWNER_FILE);
      let shouldRemove = false;
      try {
        const raw = JSON.parse(await fs.promises.readFile(ownerPath, "utf8")) as {
          pid?: unknown;
        };
        if (typeof raw?.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0) {
          if (raw.pid !== process.pid && !isPidAlive(raw.pid)) {
            shouldRemove = true;
          }
        }
      } catch {
        // Missing or corrupt owner file: remove only once past the creation grace window.
        try {
          const st = await fs.promises.stat(entryPath);
          if (Date.now() - st.mtimeMs > MIGRATION_TMP_ORPHAN_GRACE_MS) {
            shouldRemove = true;
          }
        } catch {
          shouldRemove = false;
        }
      }
      if (shouldRemove) {
        await fs.promises.rm(entryPath, { recursive: true, force: true }).catch(() => {});
        removed++;
      }
    }
    return removed;
  }

  private pendingEmbeddedClearsPath(): string {
    return path.join(this.miraHome, "browser", "pending-embedded-clears.json");
  }

  readPendingEmbeddedClears(): Set<string> {
    const file = this.pendingEmbeddedClearsPath();
    if (!fs.existsSync(file)) return new Set();
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return new Set();
      return new Set(parsed.filter((v): v is string => typeof v === "string" && v.length > 0));
    } catch {
      return new Set();
    }
  }

  private writePendingEmbeddedClears(ids: ReadonlySet<string>): void {
    const file = this.pendingEmbeddedClearsPath();
    if (ids.size === 0) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const sorted = [...ids].sort((a, b) => a.localeCompare(b));
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(sorted, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  private enqueuePendingEmbeddedClear(profileId: string): void {
    const ids = this.readPendingEmbeddedClears();
    if (ids.has(profileId)) return;
    ids.add(profileId);
    this.writePendingEmbeddedClears(ids);
  }

  private removePendingEmbeddedClear(profileId: string): void {
    const ids = this.readPendingEmbeddedClears();
    if (!ids.delete(profileId)) return;
    this.writePendingEmbeddedClears(ids);
  }

  /**
   * Resolves the connected browser host ONLY if it explicitly declares the
   * `persistentContexts` capability.
   */
  resolveEmbeddedHost(): CdpConnection | null {
    const host = this.options.getBrowserHost?.() ?? null;
    if (!host?.isConnected()) return null;
    return host.supportsPersistentContexts === true ? host : null;
  }

  private shouldUseEmbedded(meta: StoredProfileMeta): CdpConnection | null {
    if ((meta.hostPreference ?? "auto") === "external") return null;
    return this.resolveEmbeddedHost();
  }

  async flushPendingEmbeddedClears(targetProfileId?: string): Promise<void> {
    const host = this.resolveEmbeddedHost();
    if (!host) return;
    const pending = this.readPendingEmbeddedClears();
    const ids = targetProfileId
      ? pending.has(targetProfileId)
        ? [targetProfileId]
        : []
      : [...pending];
    for (const id of ids) {
      let inFlight = this.clearingEmbeddedInFlight.get(id);
      if (!inFlight) {
        inFlight = (async () => {
          const activeHost = this.resolveEmbeddedHost();
          if (!activeHost) {
            throw new Error("Embedded browser host is not connected.");
          }
          await activeHost.send("Mira.clearPersistentContext", { persistentKey: id });
          this.removePendingEmbeddedClear(id);
        })().finally(() => {
          if (this.clearingEmbeddedInFlight.get(id) === inFlight) {
            this.clearingEmbeddedInFlight.delete(id);
          }
        });
        this.clearingEmbeddedInFlight.set(id, inFlight);
      }
      await inFlight;
    }
  }

  /** True when the profile currently has an active lease or running Chromium process. */
  isProfileBusy(profileId: string): boolean {
    if (this.leases.has(profileId) || this.namedProcesses.has(profileId)) {
      return true;
    }
    const lockPath = path.join(this.profilesRoot(), profileId, "lock");
    let content: string;
    try {
      content = fs.readFileSync(lockPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return this.isChromeRunningOn(profileId);
      }
      // Lock file exists (or cannot be read): conservatively treat as busy (S3).
      return true;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      // Corrupt or partially written lock file: conservatively treat as busy (S3).
      return true;
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof (raw as { pid?: unknown }).pid !== "number" ||
      !Number.isInteger((raw as { pid: number }).pid) ||
      (raw as { pid: number }).pid <= 0
    ) {
      return true;
    }
    try {
      process.kill((raw as { pid: number }).pid, 0);
      return true;
    } catch (err) {
      // ESRCH means the PID is gone; EPERM means it is alive under another UID.
      return (err as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }

  /** Another Core's idle Chrome holds no lease lock, only its own `<host>-<pid>` singleton. */
  private isChromeRunningOn(profileId: string): boolean {
    let owner: string;
    try {
      owner = fs.readlinkSync(
        path.join(this.profilesRoot(), profileId, "user-data", "SingletonLock"),
      );
    } catch {
      return false;
    }
    const pid = Number(owner.slice(owner.lastIndexOf("-") + 1));
    return Number.isInteger(pid) && pid > 0 && isPidAlive(pid);
  }

  /** True when the shared ephemeral browser host process is running. */
  isEphemeralHostRunning(): boolean {
    return this.ephemeralHost !== null || this.ephemeralHostPromise !== null;
  }

  private snapshotsRoot(profileId: string): string {
    return path.join(this.miraHome, "browser", "snapshots", profileId);
  }

  downloadsDir(taskId: string): string {
    const safe = taskId.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
    const dir = path.join(this.miraHome, "browser", "downloads", safe);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private resolveBinaryOrThrow(): string {
    const custom = this.options.getBinary?.();
    if (custom) return custom;
    const found = resolvePreferredBrowserBinary(this.miraHome);
    if (!found.binary) {
      throw new Error(
        "No Chrome for Testing or local Chromium browser found. Run `mira browser engine install` or install Google Chrome.",
      );
    }
    return found.binary;
  }

  /** Custom binaries (tests) always run headless. */
  private resolveHeadedBinary(): string | undefined {
    return this.options.getBinary ? undefined : resolveHeadedBrowserBinary();
  }

  /**
   * Restarts a running profile with or without a real window. Its open pages are gone
   * afterwards; session cookies, which Chrome drops on exit, are carried over.
   */
  async restartProfile(profileId: string, headed: boolean): Promise<CdpConnection> {
    const current = this.namedProcesses.get(profileId);
    if (!current) throw new Error(`Browser profile "${profileId}" is not running.`);
    if (current.embedded) {
      throw new Error(
        "Embedded browser profiles already run in the desktop app window and cannot be restarted into a separate window.",
      );
    }
    clearTimeout(current.idleTimer ?? undefined);
    const restart = async () => {
      const { cookies } = await current.connection.send<{
        cookies: ReadonlyArray<{ readonly session?: boolean; readonly [key: string]: unknown }>;
      }>("Storage.getCookies", {});
      await current.connection.close();
      const next = this.launchNamedProcess(
        current.meta,
        current.contextId,
        headed,
        current.proxyUrl,
      );
      const sessionCookies = cookies
        .filter((c) => c.session)
        .map(({ session: _session, size: _size, expires: _expires, ...cookie }) => cookie);
      if (sessionCookies.length > 0) {
        await next.connection.send("Storage.setCookies", { cookies: sessionCookies });
      }
      return next.connection;
    };
    const replacing = restart();
    current.replacing = replacing;
    try {
      return await replacing;
    } finally {
      // The last tab may have closed meanwhile.
      this.scheduleNamedProcessIdleCheck(profileId);
    }
  }

  private async ensureProjectDefaultProfile(projectCwd: string): Promise<string> {
    const root = resolveCanonicalProjectRoot(projectCwd);
    const existing = this.readAllStoredMetas().find(
      (p) =>
        p.scope === "project" &&
        p.projectPath === root &&
        p.name.toLowerCase() === PROJECT_DEFAULT_PROFILE_NAME,
    );
    if (existing) return existing.id;
    const created = await this.createProfile({
      name: PROJECT_DEFAULT_PROFILE_NAME,
      scope: "project",
      projectCwd,
    });
    return created.id;
  }

  /** Lets the next holder take over a profile whose open tabs are no longer agent-driven. */
  setLeaseTransferable(profileId: string, transferable: boolean): void {
    const lease = this.leases.get(profileId);
    if (!lease || lease.transferable === transferable) return;
    lease.transferable = transferable;
    if (!transferable) return;
    const waiters = this.leaseWaiters.get(profileId);
    const next = waiters?.shift();
    if (waiters?.length === 0) this.leaseWaiters.delete(profileId);
    next?.();
  }

  /** Re-binds an open profile to a session resuming one of its tabs. */
  reacquireLease(profileId: string, sessionId: string, projectCwd?: string): boolean {
    const lease = this.leases.get(profileId);
    const proc = this.namedProcesses.get(profileId);
    if (!lease || !proc) return false;
    if (!lease.transferable) return lease.sessionId === sessionId;
    this.transferLease(lease, { holderKind: "agent", holderId: sessionId, sessionId });
    this.options.egressProxy.updateContextOwner(proc.contextId, sessionId, projectCwd, "agent");
    return true;
  }

  private transferLease(
    lease: ActiveLease,
    holder: {
      readonly holderKind: "agent" | "human";
      readonly holderId: string;
      readonly sessionId?: string;
    },
  ): void {
    lease.holderKind = holder.holderKind;
    lease.holderId = holder.holderId;
    lease.sessionId = holder.sessionId;
    lease.acquiredAt = Date.now();
    lease.transferable = false;
    this.options.onProfilesChanged?.();
  }

  private readAllStoredMetas(): StoredProfileMeta[] {
    const root = this.profilesRoot();
    if (!fs.existsSync(root)) return [];
    const out: StoredProfileMeta[] = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const metaPath = path.join(root, entry.name, "meta.json");
      if (!fs.existsSync(metaPath)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as StoredProfileMeta;
        if (parsed && typeof parsed.id === "string" && typeof parsed.name === "string") {
          out.push(parsed);
        }
      } catch {
        // ignore corrupt meta
      }
    }
    return out;
  }

  private writeMeta(meta: StoredProfileMeta): void {
    const dir = path.join(this.profilesRoot(), meta.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  }

  private findStoredProfile(
    nameOrId: string,
    projectCwd?: string,
  ): StoredProfileMeta | undefined {
    const trimmedProject = projectCwd?.trim() || undefined;
    const canonicalProject = trimmedProject
      ? resolveCanonicalProjectRoot(trimmedProject)
      : undefined;
    const all = this.readAllStoredMetas();
    // Exact ID match first (respecting project visibility)
    const byId = all.find((p) => p.id === nameOrId);
    if (byId) {
      if (byId.scope === "project" && canonicalProject && byId.projectPath !== canonicalProject) {
        return undefined;
      }
      return byId;
    }
    // Project-scoped name takes precedence over global name when inside that project
    if (canonicalProject) {
      const projMatch = all.find(
        (p) =>
          p.scope === "project" &&
          p.projectPath === canonicalProject &&
          p.name.toLowerCase() === nameOrId.trim().toLowerCase(),
      );
      if (projMatch) return projMatch;
    }
    return all.find(
      (p) => p.scope === "global" && p.name.toLowerCase() === nameOrId.trim().toLowerCase(),
    );
  }

  listProfiles(options?: {
    readonly projectCwd?: string;
    readonly projectOnly?: boolean;
  }): readonly BrowserProfileView[] {
    const trimmedProject = options?.projectCwd?.trim() || undefined;
    const canonicalProject = trimmedProject
      ? resolveCanonicalProjectRoot(trimmedProject)
      : undefined;
    const all = this.readAllStoredMetas().filter((p) => {
      if (p.scope === "global") return !options?.projectOnly;
      return Boolean(canonicalProject && p.projectPath === canonicalProject);
    });

    const views: BrowserProfileView[] = all.map((p) => {
      const lease = this.leases.get(p.id);
      const leaseView: BrowserProfileLeaseView | undefined = lease
        ? {
            holderKind: lease.holderKind,
            holderId: lease.holderId,
            ...(lease.sessionId ? { sessionId: lease.sessionId } : {}),
            acquiredAt: lease.acquiredAt,
          }
        : undefined;
      const snapDir = this.snapshotsRoot(p.id);
      const snapshotCount = fs.existsSync(snapDir)
        ? fs.readdirSync(snapDir).filter((f) => f.endsWith(".json")).length
        : 0;
      const hostPreference: BrowserProfileHostPreference = p.hostPreference ?? "auto";
      return {
        id: p.id,
        name: p.name,
        scope: p.scope,
        ...(p.projectPath ? { projectPath: p.projectPath } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(p.startUrl ? { startUrl: p.startUrl } : {}),
        createdAt: p.createdAt,
        lastUsedAt: p.lastUsedAt,
        boundOrigins: p.boundOrigins ?? [],
        snapshotCount,
        ...(leaseView ? { lease: leaseView } : {}),
        processRunning: this.namedProcesses.has(p.id),
        hostPreference,
        ...(p.signInRequired && hostPreference !== "external" ? { signInRequired: true as const } : {}),
      };
    });

    // Merge declared-but-missing profiles from `<project>/.mira/browser.yml`
    if (canonicalProject) {
      const projYaml = readProjectBrowserYaml(canonicalProject);
      if (projYaml.profiles) {
        const existingNames = new Set(views.map((v) => v.name.toLowerCase()));
        for (const [declName, declMeta] of Object.entries(projYaml.profiles)) {
          if (existingNames.has(declName.toLowerCase())) continue;
          views.push({
            id: `declared:${declName}`,
            name: declName,
            scope: "project",
            projectPath: canonicalProject,
            ...(declMeta.description ? { description: declMeta.description } : {}),
            ...(declMeta.startUrl ? { startUrl: declMeta.startUrl } : {}),
            createdAt: 0,
            lastUsedAt: 0,
            boundOrigins: [],
            snapshotCount: 0,
            hostPreference: "auto",
            declaredOnly: true,
          });
        }
      }
    }

    return views.sort((a, b) => a.name.localeCompare(b.name));
  }

  async createProfile(input: {
    readonly name: string;
    readonly scope?: BrowserProfileScope;
    readonly projectCwd?: string;
    readonly description?: string;
    readonly startUrl?: string;
    readonly fromProfile?: string;
  }): Promise<BrowserProfileView> {
    const cleanName = sanitizeProfileName(input.name);
    const scope: BrowserProfileScope = input.scope ?? (input.projectCwd ? "project" : "global");
    const canonicalProject =
      scope === "project" && input.projectCwd
        ? resolveCanonicalProjectRoot(input.projectCwd)
        : undefined;
    if (scope === "project" && !canonicalProject) {
      throw new Error("Creating a project-scoped profile requires a project workspace path.");
    }

    const dup = this.readAllStoredMetas().find(
      (p) =>
        p.scope === scope &&
        p.projectPath === canonicalProject &&
        p.name.toLowerCase() === cleanName.toLowerCase(),
    );
    if (dup) {
      throw new Error(`Browser profile "${cleanName}" already exists in ${scope} scope.`);
    }

    const id = `prof_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const projYaml = canonicalProject ? readProjectBrowserYaml(canonicalProject) : {};
    const decl = projYaml.profiles?.[cleanName];

    const meta: StoredProfileMeta = {
      id,
      name: cleanName,
      scope,
      ...(canonicalProject ? { projectPath: canonicalProject } : {}),
      ...(input.description ?? decl?.description
        ? { description: input.description ?? decl?.description }
        : {}),
      ...(input.startUrl ?? decl?.startUrl
        ? { startUrl: input.startUrl ?? decl?.startUrl }
        : {}),
      createdAt: now,
      lastUsedAt: now,
      boundOrigins: [],
      ...(this.resolveHeadedBinary() ? { engine: "chrome" as const } : {}),
    };

    const userDataDir = path.join(this.profilesRoot(), id, "user-data");
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    this.writeMeta(meta);

    if (input.fromProfile) {
      const src = this.findStoredProfile(input.fromProfile, input.projectCwd);
      if (!src) {
        throw new Error(`Source profile "${input.fromProfile}" not found.`);
      }
      const snap = await this.createSnapshot(src.name, {
        projectCwd: input.projectCwd,
        snapshotName: `seed-for-${cleanName}`,
      });
      const snapData = this.loadSnapshotData(src.id, snap.id);
      if (!snapData) {
        throw new Error(`Snapshot "${snap.id}" not found for source profile "${src.name}".`);
      }
      try {
        await this.applySnapshotToProfile(meta, snapData, { projectCwd: input.projectCwd });
      } catch (err) {
        // Do not leave a half-copied profile that also blocks its name.
        await this.deleteProfile(meta.id, input.projectCwd).catch(() => {});
        throw err;
      }
    }

    this.options.onProfilesChanged?.();
    const view = this.listProfiles({ projectCwd: input.projectCwd }).find((v) => v.id === id);
    if (!view) throw new Error("Failed reading created profile.");
    return view;
  }

  renameProfile(
    currentName: string,
    newName: string,
    projectCwd?: string,
  ): BrowserProfileView {
    const cleanNew = sanitizeProfileName(newName);
    const meta = this.findStoredProfile(currentName, projectCwd);
    if (!meta) {
      throw new Error(`Browser profile "${currentName}" not found.`);
    }
    if (this.leases.has(meta.id)) {
      throw new Error(`Profile "${meta.name}" is currently leased and cannot be renamed.`);
    }
    const dup = this.readAllStoredMetas().find(
      (p) =>
        p.id !== meta.id &&
        p.scope === meta.scope &&
        p.projectPath === meta.projectPath &&
        p.name.toLowerCase() === cleanNew.toLowerCase(),
    );
    if (dup) {
      throw new Error(`Browser profile "${cleanNew}" already exists.`);
    }
    meta.name = cleanNew;
    this.writeMeta(meta);
    this.options.onProfilesChanged?.();
    return this.listProfiles({ projectCwd }).find((v) => v.id === meta.id)!;
  }

  async setProfileHostPreference(
    nameOrId: string,
    hostPreference: BrowserProfileHostPreference,
    projectCwd?: string,
  ): Promise<BrowserProfileView> {
    if (hostPreference !== "auto" && hostPreference !== "external") {
      throw new Error(`Invalid hostPreference "${String(hostPreference)}". Expected "auto" or "external".`);
    }
    const meta = this.findStoredProfile(nameOrId, projectCwd);
    if (!meta) {
      throw new Error(`Browser profile "${nameOrId}" not found.`);
    }
    if (this.leases.has(meta.id)) {
      throw new Error(
        `Profile "${meta.name}" is currently in use; close its tabs before changing its browser host.`,
      );
    }
    await this.stopNamedProcess(meta.id);
    meta.hostPreference = hostPreference;
    this.writeMeta(meta);
    this.options.onProfilesChanged?.();
    return this.listProfiles({ projectCwd }).find((v) => v.id === meta.id)!;
  }

  clearSignInRequired(profileId: string): void {
    const meta = this.readAllStoredMetas().find((p) => p.id === profileId);
    if (!meta || !meta.signInRequired) return;
    delete meta.signInRequired;
    this.writeMeta(meta);
    this.options.onProfilesChanged?.();
  }

  async clearProfile(nameOrId: string, projectCwd?: string): Promise<ProfileClearResult> {
    const meta = this.findStoredProfile(nameOrId, projectCwd);
    if (!meta) {
      throw new Error(`Browser profile "${nameOrId}" not found.`);
    }
    if (this.leases.has(meta.id)) {
      throw new Error(`Profile "${meta.name}" is currently in use; release or close its tabs before clearing.`);
    }
    this.activeMigrationControllers.get(meta.id)?.abort();
    await this.stopNamedProcess(meta.id);
    const userDataDir = path.join(this.profilesRoot(), meta.id, "user-data");
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    fs.rmSync(path.join(this.profilesRoot(), meta.id, "storage-cache.json"), { force: true });
    fs.rmSync(this.pendingStorageHydrationPath(meta.id), { force: true });
    meta.boundOrigins = [];
    meta.lastUsedAt = Date.now();
    delete meta.embeddedMigratedAt;
    delete meta.embeddedMigrationFailed;
    delete meta.signInRequired;
    this.writeMeta(meta);
    this.enqueuePendingEmbeddedClear(meta.id);
    let embeddedCleared = false;
    try {
      if (this.resolveEmbeddedHost()) {
        await this.flushPendingEmbeddedClears(meta.id);
        embeddedCleared = true;
      }
    } finally {
      this.options.onProfilesChanged?.();
    }
    return {
      embeddedCleared,
      pendingEmbeddedClear: this.readPendingEmbeddedClears().has(meta.id),
    };
  }

  async deleteProfile(nameOrId: string, projectCwd?: string): Promise<ProfileClearResult> {
    const meta = this.findStoredProfile(nameOrId, projectCwd);
    if (!meta) {
      throw new Error(`Browser profile "${nameOrId}" not found.`);
    }
    if (this.leases.has(meta.id)) {
      throw new Error(`Profile "${meta.name}" is currently in use and cannot be deleted.`);
    }
    this.activeMigrationControllers.get(meta.id)?.abort();
    await this.stopNamedProcess(meta.id);
    fs.rmSync(path.join(this.profilesRoot(), meta.id), { recursive: true, force: true });
    fs.rmSync(this.snapshotsRoot(meta.id), { recursive: true, force: true });
    this.enqueuePendingEmbeddedClear(meta.id);
    let embeddedCleared = false;
    try {
      if (this.resolveEmbeddedHost()) {
        await this.flushPendingEmbeddedClears(meta.id);
        embeddedCleared = true;
      }
    } finally {
      this.options.onProfilesChanged?.();
    }
    return {
      embeddedCleared,
      pendingEmbeddedClear: this.readPendingEmbeddedClears().has(meta.id),
    };
  }

  recordOriginStorageCache(
    profileId: string | undefined,
    entry: {
      readonly origin: string;
      readonly localStorage: Record<string, string>;
      readonly sessionStorage?: Record<string, string>;
    },
  ): void {
    if (!profileId || !/^https?:\/\//i.test(entry.origin)) return;
    const cacheFile = path.join(this.profilesRoot(), profileId, "storage-cache.json");
    if (!fs.existsSync(path.dirname(cacheFile))) return;
    let existing: Record<string, StoredOriginStorage> = {};
    try {
      if (fs.existsSync(cacheFile)) {
        existing = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Record<
          string,
          StoredOriginStorage
        >;
      }
    } catch {
      existing = {};
    }
    existing[entry.origin] = {
      origin: entry.origin,
      localStorage: entry.localStorage,
      ...(entry.sessionStorage && Object.keys(entry.sessionStorage).length > 0
        ? { sessionStorage: entry.sessionStorage }
        : {}),
    };
    fs.writeFileSync(cacheFile, JSON.stringify(existing, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(cacheFile, 0o600);
    } catch {
      // ignore on platforms without chmod
    }
  }

  private readOriginStorageCache(profileId: string): ReadonlyMap<string, StoredOriginStorage> {
    const out = new Map<string, StoredOriginStorage>();
    const cacheFile = path.join(this.profilesRoot(), profileId, "storage-cache.json");
    try {
      if (fs.existsSync(cacheFile)) {
        const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as Record<
          string,
          StoredOriginStorage
        >;
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v.origin === "string" && v.localStorage) {
            out.set(k, v);
          }
        }
      }
    } catch {
      // ignore
    }
    return out;
  }

  recordVisitedOrigin(profileId: string | undefined, origin: string): void {
    if (!profileId) return;
    const meta = this.readAllStoredMetas().find((p) => p.id === profileId);
    if (!meta) return;
    if (!meta.boundOrigins.includes(origin)) {
      meta.boundOrigins = [...meta.boundOrigins, origin].slice(-25);
    }
    meta.lastUsedAt = Date.now();
    this.writeMeta(meta);
  }

  private async ensureEphemeralHost(): Promise<CdpConnection> {
    const browserHost = this.options.getBrowserHost?.() ?? null;
    if (browserHost?.isConnected()) {
      // Retire an idle self-launched Chrome host so new ephemeral contexts use the connected browser host.
      if (
        this.ephemeralHost &&
        this.ephemeralHost.connection !== browserHost &&
        this.ephemeralHost.activeContexts === 0
      ) {
        const idlePipe = this.ephemeralHost;
        if (idlePipe.idleTimer) clearTimeout(idlePipe.idleTimer);
        this.ephemeralHost = null;
        if (!idlePipe.connection.managedExternally) {
          void idlePipe.connection.close().catch(() => {});
        }
      }
      if (!this.ephemeralHost || this.ephemeralHost.activeContexts === 0) {
        if (this.ephemeralHost?.connection !== browserHost) {
          this.ephemeralHost = {
            connection: browserHost,
            userDataDir: "",
            activeContexts: 0,
            idleTimer: null,
          };
          browserHost.onClose(() => {
            if (this.ephemeralHost?.connection === browserHost) {
              this.ephemeralHost = null;
            }
          });
        }
      }
      if (this.ephemeralHost?.connection === browserHost && this.ephemeralHost.idleTimer) {
        clearTimeout(this.ephemeralHost.idleTimer);
        this.ephemeralHost.idleTimer = null;
      }
      return browserHost;
    }

    if (this.ephemeralHost?.connection.isConnected()) {
      if (this.ephemeralHost.idleTimer) {
        clearTimeout(this.ephemeralHost.idleTimer);
        this.ephemeralHost.idleTimer = null;
      }
      return this.ephemeralHost.connection;
    }
    if (this.ephemeralHostPromise) {
      return this.ephemeralHostPromise;
    }

    this.ephemeralHostPromise = (async () => {
      const binary = this.resolveBinaryOrThrow();
      const userDataDir = path.join(this.miraHome, "browser", "ephemeral-host");
      fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
      const fallbackProxy = await this.options.egressProxy.ensureContextProxy({
        contextId: "ephemeral-host-default",
      });
      const conn = new CdpPipeConnection({
        binary,
        userDataDir,
        proxyUrl: fallbackProxy.proxyUrl,
        proxyBypassList: "<-loopback>",
        useMockKeychain: true,
      });
      conn.onClose(() => {
        if (this.ephemeralHost?.connection === conn) {
          this.ephemeralHost = null;
        }
        void this.options.egressProxy.releaseContextProxy("ephemeral-host-default");
      });
      this.ephemeralHost = {
        connection: conn,
        userDataDir,
        activeContexts: 0,
        idleTimer: null,
      };
      return conn;
    })();

    try {
      return await this.ephemeralHostPromise;
    } finally {
      this.ephemeralHostPromise = null;
    }
  }

  private scheduleEphemeralHostIdleCheck(): void {
    const host = this.ephemeralHost;
    if (!host || host.activeContexts > 0) return;
    // Never close an externally managed browser host just because no ephemeral tab is open.
    if (host.connection.managedExternally) return;
    if (host.idleTimer) clearTimeout(host.idleTimer);
    const t = setTimeout(() => {
      if (
        this.ephemeralHost === host &&
        host.activeContexts === 0 &&
        !host.connection.managedExternally
      ) {
        this.ephemeralHost = null;
        void host.connection.close();
      }
    }, this.idleReapMs);
    t.unref?.();
    host.idleTimer = t;
  }

  private async evictLruIdleNamedProcessIfNeeded(): Promise<void> {
    // Only external browser processes spawn separate Chromium instances;
    // embedded persistent contexts share the already-running desktop app process.
    const externalProcesses = [...this.namedProcesses.values()].filter((p) => !p.embedded);
    if (externalProcesses.length < this.maxNamedProcesses) return;
    const isDisconnected = (p: RunningProfileProcess) =>
      !p.connection.isConnected() && !p.replacing;
    const idleCandidates = externalProcesses
      .filter((p) => {
        if (isDisconnected(p)) return true;
        const viewers = this.options.getViewerCountForProfile?.(p.profileId) ?? 0;
        const lease = this.leases.get(p.profileId);
        const humanHeld = this.options.hasHumanControlledTab?.(p.profileId) ?? false;
        return (!lease || lease.transferable) && !humanHeld && viewers === 0;
      })
      .sort(
        (a, b) =>
          Number(isDisconnected(b)) - Number(isDisconnected(a)) ||
          Number(this.leases.has(a.profileId)) - Number(this.leases.has(b.profileId)) ||
          a.lastActiveAt - b.lastActiveAt,
      );

    if (idleCandidates.length === 0) {
      const busyNames = externalProcesses
        .map((p) => p.meta.name)
        .sort((a, b) => a.localeCompare(b));
      throw new ProfileCapacityError(this.maxNamedProcesses, busyNames);
    }
    await this.stopNamedProcess(idleCandidates[0]!.profileId);
  }

  private findExternalCookiesDb(userDataDir: string): string | undefined {
    const candidates = [
      path.join(userDataDir, "Default", "Network", "Cookies"),
      path.join(userDataDir, "Default", "Cookies"),
    ];
    for (const candidate of candidates) {
      try {
        const st = fs.statSync(candidate);
        if (st.isFile() && st.size > 0) return candidate;
      } catch {
        // ignore missing
      }
    }
    return undefined;
  }

  private hasExternalProfileData(meta: StoredProfileMeta): boolean {
    const userDataDir = path.join(this.profilesRoot(), meta.id, "user-data");
    if (this.findExternalCookiesDb(userDataDir)) return true;
    const cachedOrigins = this.readOriginStorageCache(meta.id);
    if (cachedOrigins.size > 0) return true;
    return (meta.boundOrigins?.length ?? 0) > 0;
  }

  private async extractExternalStateFromCopy(
    meta: StoredProfileMeta,
    userDataDir: string,
    signal: AbortSignal,
  ): Promise<{ cookies: StoredCookieEntry[]; origins: StoredOriginStorage[] }> {
    throwIfAborted(signal);
    const installed = meta.engine === "chrome" ? this.resolveHeadedBinary() : undefined;
    const binary =
      installed ?? this.options.getBinary?.() ?? resolvePreferredBrowserBinary(this.miraHome).binary;
    if (!binary) {
      throw new Error("No external browser binary available for sign-in migration.");
    }

    const tmpBase = this.migrationTmpRoot();
    await fs.promises.mkdir(tmpBase, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(tmpBase, 0o700).catch(() => {});
    const tmpCopyRoot = path.join(
      tmpBase,
      `mig-${meta.id}-${process.pid}-${randomUUID().slice(0, 8)}`,
    );
    await fs.promises.mkdir(tmpCopyRoot, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(tmpCopyRoot, 0o700).catch(() => {});
    const ownerPath = path.join(tmpCopyRoot, MIGRATION_TMP_OWNER_FILE);
    await fs.promises.writeFile(
      ownerPath,
      JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
      { encoding: "utf8", mode: 0o600 },
    );
    await fs.promises.chmod(ownerPath, 0o600).catch(() => {});

    const tmpUserDataDir = path.join(tmpCopyRoot, "user-data");
    let conn: CdpPipeConnection | null = null;
    let closingPromise: Promise<void> | null = null;
    const closeConn = (): Promise<void> => {
      if (conn && !closingPromise) {
        closingPromise = conn.close().catch(() => {});
      }
      return closingPromise ?? Promise.resolve();
    };
    const onAbort = () => {
      void closeConn();
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      await copyUserDataForMigrationAsync(userDataDir, tmpUserDataDir, signal);
      throwIfAborted(signal);
      conn = new CdpPipeConnection({
        binary,
        userDataDir: tmpUserDataDir,
        proxyUrl: "http://127.0.0.1:1",
        proxyBypassList: "<-loopback>",
        headless: true,
      });
      if (signal.aborted) {
        await closeConn();
        throw new Error("Migration aborted.");
      }

      const cookieRes = await raceAbort(
        conn.send<{ cookies?: StoredCookieEntry[] }>("Storage.getCookies", {}),
        signal,
      );
      throwIfAborted(signal);
      const cookies: StoredCookieEntry[] = (cookieRes.cookies ?? []).map((c) => {
        const isSession =
          typeof c.session === "boolean"
            ? c.session
            : typeof c.expires !== "number" || c.expires <= 0;
        return {
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || "/",
          session: isSession,
          ...(typeof c.hostOnly === "boolean" ? { hostOnly: c.hostOnly } : {}),
          expires: isSession ? -1 : typeof c.expires === "number" ? c.expires : -1,
          httpOnly: Boolean(c.httpOnly),
          secure: Boolean(c.secure),
          ...(c.sameSite ? { sameSite: c.sameSite } : {}),
        };
      });

      const originsMap = new Map<string, StoredOriginStorage>(this.readOriginStorageCache(meta.id));
      const missingBoundOrigins = (meta.boundOrigins ?? []).filter(
        (o) => /^https?:\/\//i.test(o) && !originsMap.has(o),
      );
      if (missingBoundOrigins.length > 0 && !signal.aborted) {
        let tempTargetId: string | undefined;
        try {
          tempTargetId = await raceAbort(createPageTarget(conn, { headed: false }), signal);
          const att = await raceAbort(
            conn.send<{ sessionId: string }>("Target.attachToTarget", {
              targetId: tempTargetId,
              flatten: true,
            }),
            signal,
          );
          await raceAbort(
            conn
              .send("DOMStorage.enable", {}, { sessionId: att.sessionId, timeoutMs: 2_500 })
              .catch(() => {}),
            signal,
          );
          for (const secOrigin of missingBoundOrigins) {
            if (signal.aborted) break;
            try {
              const domRes = await raceAbort(
                conn.send<{ entries?: Array<[string, string]> }>(
                  "DOMStorage.getDOMStorageItems",
                  {
                    storageId: {
                      securityOrigin: secOrigin,
                      isLocalStorage: true,
                    },
                  },
                  { sessionId: att.sessionId, timeoutMs: 2_500 },
                ),
                signal,
              );
              const ls: Record<string, string> = {};
              for (const pair of domRes.entries ?? []) {
                if (Array.isArray(pair) && typeof pair[0] === "string") {
                  ls[pair[0]] = String(pair[1] ?? "");
                }
              }
              if (Object.keys(ls).length > 0) {
                originsMap.set(secOrigin, { origin: secOrigin, localStorage: ls });
              }
            } catch {
              // ignore origin without persisted DOMStorage
            }
          }
          if (!signal.aborted) {
            await conn
              .send("Target.detachFromTarget", { sessionId: att.sessionId })
              .catch(() => {});
          }
        } catch {
          // DOMStorage extraction is best-effort
        } finally {
          if (tempTargetId && conn.isConnected()) {
            await conn.send("Target.closeTarget", { targetId: tempTargetId }).catch(() => {});
          }
        }
      }

      throwIfAborted(signal);
      return { cookies, origins: [...originsMap.values()] };
    } finally {
      signal.removeEventListener("abort", onAbort);
      await closeConn();
      await fs.promises.rm(tmpCopyRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async migrateExternalDataToEmbedded(
    meta: StoredProfileMeta,
    conn: CdpConnection,
    browserContextId: string,
    externalSignal?: AbortSignal,
  ): Promise<void> {
    if (externalSignal?.aborted) {
      throw new Error("Migration aborted.");
    }
    if (meta.embeddedMigratedAt !== undefined || meta.embeddedMigrationFailed) {
      return;
    }
    if (!this.hasExternalProfileData(meta)) {
      return;
    }
    if (!conn.isConnected()) {
      throw new Error("Embedded browser host disconnected before migration.");
    }

    const userDataDir = path.join(this.profilesRoot(), meta.id, "user-data");
    const hasCookiesDb = Boolean(this.findExternalCookiesDb(userDataDir));
    const abortController = new AbortController();
    this.activeMigrationControllers.set(meta.id, abortController);
    const onExternalAbort = () => abortController.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    const unsubClose = conn.onClose(() => abortController.abort());

    const runMigration = async (signal: AbortSignal): Promise<void> => {
      let cookies: StoredCookieEntry[] = [];
      let origins: StoredOriginStorage[] = [...this.readOriginStorageCache(meta.id).values()];

      if (hasCookiesDb) {
        const extracted = await this.extractExternalStateFromCopy(meta, userDataDir, signal);
        cookies = extracted.cookies;
        origins = extracted.origins;
      }

      if (signal.aborted || !conn.isConnected() || !this.profileExists(meta.id)) {
        return;
      }

      if (cookies.length > 0) {
        const payload = cookies.map((c) => {
          const isSession =
            typeof c.session === "boolean"
              ? c.session
              : typeof c.expires !== "number" || c.expires <= 0;
          return {
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path || "/",
            session: isSession,
            ...(typeof c.hostOnly === "boolean" ? { hostOnly: c.hostOnly } : {}),
            ...(!isSession ? { expires: c.expires } : {}),
            httpOnly: c.httpOnly,
            secure: c.secure,
            ...(c.sameSite ? { sameSite: c.sameSite } : {}),
          };
        });
        const applyRes = await raceAbort(
          conn.send<{ applied?: number; failed?: number }>("Storage.setCookies", {
            browserContextId,
            cookies: payload,
          }),
          signal,
        );
        if (signal.aborted || !conn.isConnected() || !this.profileExists(meta.id)) {
          return;
        }
        if (
          typeof applyRes.applied === "number" &&
          applyRes.applied === 0 &&
          (applyRes.failed ?? 0) > 0
        ) {
          throw new Error("All cookies failed to apply during migration.");
        }
        if (typeof applyRes.failed === "number" && applyRes.failed > 0) {
          console.warn(
            `[browser] migrated profile ${meta.id} with partial cookie skips (applied=${applyRes.applied ?? "?"}, failed=${applyRes.failed})`,
          );
        }
      }

      if (signal.aborted || !conn.isConnected() || !this.profileExists(meta.id)) {
        return;
      }

      const pendingMap: Record<string, StoredOriginStorage> = {};
      for (const item of origins) {
        if (!/^https?:\/\//i.test(item.origin)) continue;
        const hasLs = item.localStorage && Object.keys(item.localStorage).length > 0;
        const hasSs = item.sessionStorage && Object.keys(item.sessionStorage).length > 0;
        if (!hasLs && !hasSs) continue;
        pendingMap[item.origin] = {
          origin: item.origin,
          localStorage: item.localStorage,
          ...(hasSs ? { sessionStorage: item.sessionStorage } : {}),
        };
      }
      this.writePendingStorageHydration(meta.id, pendingMap);

      meta.embeddedMigratedAt = Date.now();
      delete meta.embeddedMigrationFailed;
      delete meta.signInRequired;
      this.writeMeta(meta);
      this.options.onProfilesChanged?.();
    };

    const migrationPromise = runMigration(abortController.signal);
    const cleanupTrack = migrationPromise.then(
      () => {},
      () => {},
    );
    this.activeMigrationCleanups.add(cleanupTrack);
    void cleanupTrack.finally(() => {
      this.activeMigrationCleanups.delete(cleanupTrack);
    });

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        migrationPromise,
        new Promise<never>((_resolve, reject) => {
          timeoutTimer = setTimeout(() => {
            abortController.abort();
            reject(new Error(`Migration timed out after ${this.migrationTimeoutMs}ms`));
          }, this.migrationTimeoutMs);
          timeoutTimer.unref?.();
        }),
      ]);
    } catch (err) {
      abortController.abort();
      if (!conn.isConnected() || externalSignal?.aborted) {
        throw err;
      }
      if (!this.profileExists(meta.id)) {
        return;
      }
      // Never log raw errors that could potentially contain cookie details.
      console.warn(`[browser] external sign-in migration failed for profile ${meta.id}`);
      meta.embeddedMigrationFailed = true;
      meta.signInRequired = true;
      this.writeMeta(meta);
      this.options.onProfilesChanged?.();
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
      unsubClose();
      if (this.activeMigrationControllers.get(meta.id) === abortController) {
        this.activeMigrationControllers.delete(meta.id);
      }
    }
  }

  private assertStartNotCancelled(entry: InFlightProfileStart, profileId: string): void {
    if (entry.cancelled) {
      throw new Error(entry.cancelReason ?? `Profile "${profileId}" start-up was cancelled.`);
    }
  }

  private async cancelInFlightStart(profileId: string, reason: string): Promise<void> {
    const entry = this.startingProfiles.get(profileId);
    if (!entry) return;
    entry.cancelled = true;
    entry.cancelReason = entry.cancelReason ?? reason;
    entry.abortController.abort();
    await entry.promise.catch(() => {});
  }

  private resolveEffectiveProxyOwner(
    profileId: string,
    fallback: {
      readonly ownerSessionId?: string;
      readonly projectCwd?: string;
      readonly holderKind?: "agent" | "human";
    },
  ): {
    readonly ownerSessionId?: string;
    readonly projectCwd?: string;
    readonly holderKind?: "agent" | "human";
  } {
    const lease = this.leases.get(profileId);
    if (lease) {
      return {
        ownerSessionId: lease.sessionId,
        projectCwd: fallback.projectCwd,
        holderKind: lease.holderKind,
      };
    }
    return fallback;
  }

  private async runSingleFlightStart(
    profileId: string,
    spec: {
      readonly kind: "ensure" | "reattach" | "fallback";
      readonly mode: "embedded" | "external";
      readonly targetHost?: CdpConnection;
      readonly ownerSessionId?: string;
      readonly projectCwd?: string;
      readonly holderKind?: "agent" | "human";
    },
    work: (entry: InFlightProfileStart) => Promise<RunningProfileProcess>,
  ): Promise<RunningProfileProcess> {
    while (true) {
      const existing = this.startingProfiles.get(profileId);
      if (existing) {
        const compatible =
          !existing.cancelled &&
          existing.mode === spec.mode &&
          (spec.mode === "external" || existing.targetHost === spec.targetHost);
        if (compatible) {
          existing.ownerSessionId = spec.ownerSessionId;
          existing.projectCwd = spec.projectCwd;
          existing.holderKind = spec.holderKind;
          return existing.promise;
        }
        if (spec.kind === "fallback" || spec.kind === "reattach") {
          existing.cancelled = true;
          existing.cancelReason = existing.cancelReason ?? `Superseded by profile "${profileId}" ${spec.kind}.`;
          existing.abortController.abort();
        }
        await existing.promise.catch(() => {});
        continue;
      }

      const entry: InFlightProfileStart = {
        promise: undefined as unknown as Promise<RunningProfileProcess>,
        kind: spec.kind,
        mode: spec.mode,
        ...(spec.targetHost ? { targetHost: spec.targetHost } : {}),
        ownerSessionId: spec.ownerSessionId,
        projectCwd: spec.projectCwd,
        holderKind: spec.holderKind,
        cancelled: false,
        abortController: new AbortController(),
      };
      const promise = (async () => {
        try {
          return await work(entry);
        } finally {
          if (this.startingProfiles.get(profileId) === entry) {
            this.startingProfiles.delete(profileId);
          }
        }
      })();
      entry.promise = promise;
      this.startingProfiles.set(profileId, entry);
      return promise;
    }
  }

  private async launchEmbeddedProfileContext(
    meta: StoredProfileMeta,
    host: CdpConnection,
    contextId: string,
    proxyUrl: string,
    startEntry: InFlightProfileStart,
  ): Promise<RunningProfileProcess> {
    this.assertStartNotCancelled(startEntry, meta.id);
    if (this.readPendingEmbeddedClears().has(meta.id)) {
      await this.flushPendingEmbeddedClears(meta.id);
      this.assertStartNotCancelled(startEntry, meta.id);
    }

    const { browserContextId } = await host.send<{ browserContextId: string }>(
      "Target.createBrowserContext",
      {
        persistentKey: meta.id,
        proxyServer: proxyUrl,
        proxyBypassList: "<-loopback>",
      },
    );

    let procRec: RunningProfileProcess | undefined;
    try {
      this.assertStartNotCancelled(startEntry, meta.id);
      if (!this.profileExists(meta.id)) {
        throw new Error(`Browser profile "${meta.name}" was deleted during start-up.`);
      }
      await this.migrateExternalDataToEmbedded(
        meta,
        host,
        browserContextId,
        startEntry.abortController.signal,
      );
      this.assertStartNotCancelled(startEntry, meta.id);
      if (!this.profileExists(meta.id)) {
        throw new Error(`Browser profile "${meta.name}" was deleted during start-up.`);
      }
      if (startEntry.kind === "ensure" && startEntry.mode === "embedded") {
        const freshMeta = this.findStoredProfile(meta.id, meta.projectPath);
        if (!freshMeta) {
          throw new Error(`Browser profile "${meta.name}" was deleted during start-up.`);
        }
        if ((freshMeta.hostPreference ?? "auto") === "external") {
          throw new Error(
            `Browser profile "${meta.name}" host preference changed to external during start-up.`,
          );
        }
      }
      const pendingHydration = this.buildPendingHydrationPayload(meta.id);

      const rec: RunningProfileProcess = {
        profileId: meta.id,
        connection: host,
        contextId,
        browserContextId,
        embedded: true,
        host: "embedded",
        meta,
        proxyUrl,
        headed: false,
        ...(pendingHydration.script ? { storageHydrationScript: pendingHydration.script } : {}),
        ...(pendingHydration.origins.length > 0
          ? { pendingHydrationOrigins: pendingHydration.origins }
          : {}),
        lastActiveAt: Date.now(),
        idleTimer: null,
      };
      procRec = rec;
      this.namedProcesses.set(meta.id, rec);

      rec.unsubClose = host.onClose(() => {
        if (rec.replacing) return;
        if (this.namedProcesses.get(meta.id) === rec) {
          if (rec.idleTimer) clearTimeout(rec.idleTimer);
          this.namedProcesses.delete(meta.id);
        }
        if (this.options.shouldHoldProfileOnDisconnect?.(meta.id)) {
          this.options.onProfilesChanged?.();
          return;
        }
        void this.options.egressProxy.releaseContextProxy(contextId);
        this.releaseLeaseByProfileId(meta.id);
        this.options.onProfilesChanged?.();
      });
    } catch (err) {
      if (procRec && this.namedProcesses.get(meta.id) === procRec) {
        procRec.unsubClose?.();
        if (procRec.idleTimer) clearTimeout(procRec.idleTimer);
        this.namedProcesses.delete(meta.id);
      }
      if (host.isConnected()) {
        await host
          .send("Target.disposeBrowserContext", { browserContextId })
          .catch(() => {});
      }
      throw err;
    }

    this.options.onProfilesChanged?.();
    return procRec;
  }

  /**
   * Re-attaches an active embedded profile to a newly connected host after a
   * brief disconnect, preserving its lease and re-applying its egress proxy
   * before any page can load.
   */
  async reattachEmbeddedProfile(
    profileId: string,
    ownerSessionId?: string,
    projectCwd?: string,
    holderKind?: "agent" | "human",
  ): Promise<RunningProfileProcess> {
    const meta = this.findStoredProfile(profileId, projectCwd);
    if (!meta) throw new Error(`Browser profile "${profileId}" not found.`);
    const host = this.resolveEmbeddedHost();
    if (!host) throw new Error("Embedded browser host is not available for reconnect.");
    return this.runSingleFlightStart(
      meta.id,
      {
        kind: "reattach",
        mode: "embedded",
        targetHost: host,
        ownerSessionId,
        projectCwd,
        holderKind,
      },
      async (entry) => {
        const latestMeta = this.findStoredProfile(meta.id, projectCwd ?? meta.projectPath);
        if (!latestMeta) throw new Error(`Browser profile "${profileId}" not found.`);
        if ((latestMeta.hostPreference ?? "auto") === "external") {
          throw new Error(
            `Browser profile "${latestMeta.name}" is configured to use the external browser.`,
          );
        }
        const activeHost = this.resolveEmbeddedHost();
        if (!activeHost || activeHost !== host) {
          throw new Error("Embedded browser host is not available for reconnect.");
        }
        const existing = this.namedProcesses.get(latestMeta.id);
        if (
          existing?.connection.isConnected() &&
          existing.embedded &&
          existing.connection === host
        ) {
          if (existing.idleTimer) {
            clearTimeout(existing.idleTimer);
            existing.idleTimer = null;
          }
          existing.lastActiveAt = Date.now();
          const owner = this.resolveEffectiveProxyOwner(latestMeta.id, entry);
          this.options.egressProxy.updateContextOwner(
            existing.contextId,
            owner.ownerSessionId,
            owner.projectCwd,
            owner.holderKind,
          );
          return existing;
        }
        const contextId = `named:${latestMeta.id}`;
        const proxy = await this.options.egressProxy.ensureContextProxy({
          contextId,
          holderKind: entry.holderKind,
          ownerSessionId: entry.ownerSessionId,
          projectCwd: entry.projectCwd ?? latestMeta.projectPath,
        });
        try {
          this.assertStartNotCancelled(entry, latestMeta.id);
          const ownerBefore = this.resolveEffectiveProxyOwner(latestMeta.id, entry);
          this.options.egressProxy.updateContextOwner(
            contextId,
            ownerBefore.ownerSessionId,
            ownerBefore.projectCwd,
            ownerBefore.holderKind,
          );
          const prev = this.namedProcesses.get(latestMeta.id);
          if (prev) {
            prev.unsubClose?.();
            if (prev.idleTimer) clearTimeout(prev.idleTimer);
            this.namedProcesses.delete(latestMeta.id);
          }
          const proc = await this.launchEmbeddedProfileContext(
            latestMeta,
            host,
            contextId,
            proxy.proxyUrl,
            entry,
          );
          const ownerAfter = this.resolveEffectiveProxyOwner(latestMeta.id, entry);
          this.options.egressProxy.updateContextOwner(
            contextId,
            ownerAfter.ownerSessionId,
            ownerAfter.projectCwd,
            ownerAfter.holderKind,
          );
          return proc;
        } catch (err) {
          if (this.namedProcesses.get(latestMeta.id)?.contextId !== contextId) {
            await this.options.egressProxy.releaseContextProxy(contextId);
          }
          throw err;
        }
      },
    );
  }

  /**
   * Switches a disconnected embedded profile onto an external browser process
   * while keeping its existing lease and egress proxy intact.
   */
  async fallbackProfileToExternal(
    profileId: string,
    ownerSessionId?: string,
    projectCwd?: string,
    holderKind?: "agent" | "human",
  ): Promise<RunningProfileProcess> {
    const meta = this.findStoredProfile(profileId, projectCwd);
    if (!meta) throw new Error(`Browser profile "${profileId}" not found.`);
    return this.runSingleFlightStart(
      meta.id,
      {
        kind: "fallback",
        mode: "external",
        ownerSessionId,
        projectCwd,
        holderKind,
      },
      async (entry) => {
        const latestMeta = this.findStoredProfile(meta.id, projectCwd ?? meta.projectPath);
        if (!latestMeta) throw new Error(`Browser profile "${profileId}" not found.`);
        const existing = this.namedProcesses.get(latestMeta.id);
        if (existing?.connection.isConnected() && !existing.embedded) {
          if (existing.idleTimer) {
            clearTimeout(existing.idleTimer);
            existing.idleTimer = null;
          }
          existing.lastActiveAt = Date.now();
          const owner = this.resolveEffectiveProxyOwner(latestMeta.id, entry);
          this.options.egressProxy.updateContextOwner(
            existing.contextId,
            owner.ownerSessionId,
            owner.projectCwd,
            owner.holderKind,
          );
          return existing;
        }
        const prev = this.namedProcesses.get(latestMeta.id);
        if (prev) {
          prev.unsubClose?.();
          if (prev.idleTimer) clearTimeout(prev.idleTimer);
          this.namedProcesses.delete(latestMeta.id);
        }
        await this.evictLruIdleNamedProcessIfNeeded();
        this.assertStartNotCancelled(entry, latestMeta.id);
        const contextId = `named:${latestMeta.id}`;
        const proxy = await this.options.egressProxy.ensureContextProxy({
          contextId,
          holderKind: entry.holderKind,
          ownerSessionId: entry.ownerSessionId,
          projectCwd: entry.projectCwd ?? latestMeta.projectPath,
        });
        try {
          this.assertStartNotCancelled(entry, latestMeta.id);
          if (!this.profileExists(latestMeta.id)) {
            throw new Error(`Browser profile "${latestMeta.name}" was deleted during start-up.`);
          }
          const owner = this.resolveEffectiveProxyOwner(latestMeta.id, entry);
          this.options.egressProxy.updateContextOwner(
            contextId,
            owner.ownerSessionId,
            owner.projectCwd,
            owner.holderKind,
          );
          return this.launchNamedProcess(latestMeta, contextId, false, proxy.proxyUrl);
        } catch (err) {
          if (this.namedProcesses.get(latestMeta.id)?.contextId !== contextId) {
            await this.options.egressProxy.releaseContextProxy(contextId);
          }
          throw err;
        }
      },
    );
  }

  /** Releases lease and egress proxy for a profile whose embedded host disconnected. */
  async releaseDisconnectedProfile(profileId: string): Promise<void> {
    await this.cancelInFlightStart(profileId, `Profile "${profileId}" was released.`);
    const prev = this.namedProcesses.get(profileId);
    if (prev) {
      prev.unsubClose?.();
      if (prev.idleTimer) clearTimeout(prev.idleTimer);
      this.namedProcesses.delete(profileId);
    }
    await this.options.egressProxy.releaseContextProxy(`named:${profileId}`);
    this.releaseLeaseByProfileId(profileId);
  }

  private async ensureNamedProcess(
    meta: StoredProfileMeta,
    ownerSessionId?: string,
    projectCwd?: string,
    holderKind?: "agent" | "human",
  ): Promise<RunningProfileProcess> {
    const preferredHost = this.shouldUseEmbedded(meta);
    const desiredMode = preferredHost ? "embedded" : "external";
    const inFlight = this.startingProfiles.get(meta.id);
    if (!inFlight) {
      const existing = this.namedProcesses.get(meta.id);
      if (existing?.connection.isConnected() && !existing.replacing) {
        const sameMode =
          (existing.embedded && preferredHost !== null && existing.connection === preferredHost) ||
          (!existing.embedded && preferredHost === null);
        if (sameMode) {
          if (existing.idleTimer) {
            clearTimeout(existing.idleTimer);
            existing.idleTimer = null;
          }
          existing.lastActiveAt = Date.now();
          this.options.egressProxy.updateContextOwner(
            existing.contextId,
            ownerSessionId,
            projectCwd,
            holderKind,
          );
          return existing;
        }
      }
    }

    return this.runSingleFlightStart(
      meta.id,
      {
        kind: "ensure",
        mode: desiredMode,
        ...(preferredHost ? { targetHost: preferredHost } : {}),
        ownerSessionId,
        projectCwd,
        holderKind,
      },
      async (entry) => {
        await this.namedProcesses.get(meta.id)?.replacing?.catch(() => {});
        this.assertStartNotCancelled(entry, meta.id);

        const latestMeta = this.findStoredProfile(meta.id, projectCwd ?? meta.projectPath);
        if (!latestMeta) {
          throw new Error(`Browser profile "${meta.name}" not found.`);
        }
        const effectiveHost = this.shouldUseEmbedded(latestMeta);
        if (
          (entry.mode === "embedded" && effectiveHost !== entry.targetHost) ||
          (entry.mode === "external" && effectiveHost !== null)
        ) {
          throw new Error(`Browser profile "${latestMeta.name}" host mode changed during start-up.`);
        }

        const existing = this.namedProcesses.get(latestMeta.id);
        if (existing?.connection.isConnected()) {
          const sameMode =
            (existing.embedded && effectiveHost !== null && existing.connection === effectiveHost) ||
            (!existing.embedded && effectiveHost === null);
          if (sameMode) {
            if (existing.idleTimer) {
              clearTimeout(existing.idleTimer);
              existing.idleTimer = null;
            }
            existing.lastActiveAt = Date.now();
            const owner = this.resolveEffectiveProxyOwner(latestMeta.id, entry);
            this.options.egressProxy.updateContextOwner(
              existing.contextId,
              owner.ownerSessionId,
              owner.projectCwd,
              owner.holderKind,
            );
            return existing;
          }
          await this.stopNamedProcessInternal(latestMeta.id);
          this.assertStartNotCancelled(entry, latestMeta.id);
        } else if (existing) {
          existing.unsubClose?.();
          if (existing.idleTimer) clearTimeout(existing.idleTimer);
          this.namedProcesses.delete(latestMeta.id);
        }

        const contextId = `named:${latestMeta.id}`;
        if (effectiveHost) {
          const proxy = await this.options.egressProxy.ensureContextProxy({
            contextId,
            holderKind: entry.holderKind,
            ownerSessionId: entry.ownerSessionId,
            projectCwd: entry.projectCwd ?? latestMeta.projectPath,
          });
          try {
            this.assertStartNotCancelled(entry, latestMeta.id);
            const ownerBefore = this.resolveEffectiveProxyOwner(latestMeta.id, entry);
            this.options.egressProxy.updateContextOwner(
              contextId,
              ownerBefore.ownerSessionId,
              ownerBefore.projectCwd,
              ownerBefore.holderKind,
            );
            this.options.egressProxy.resetContextTaint(contextId);
            const proc = await this.launchEmbeddedProfileContext(
              latestMeta,
              effectiveHost,
              contextId,
              proxy.proxyUrl,
              entry,
            );
            const ownerAfter = this.resolveEffectiveProxyOwner(latestMeta.id, entry);
            this.options.egressProxy.updateContextOwner(
              contextId,
              ownerAfter.ownerSessionId,
              ownerAfter.projectCwd,
              ownerAfter.holderKind,
            );
            return proc;
          } catch (err) {
            if (this.namedProcesses.get(latestMeta.id)?.contextId !== contextId) {
              await this.options.egressProxy.releaseContextProxy(contextId);
            }
            throw err;
          }
        }

        await this.evictLruIdleNamedProcessIfNeeded();
        this.assertStartNotCancelled(entry, latestMeta.id);
        const proxy = await this.options.egressProxy.ensureContextProxy({
          contextId,
          holderKind: entry.holderKind,
          ownerSessionId: entry.ownerSessionId,
          projectCwd: entry.projectCwd ?? latestMeta.projectPath,
        });
        try {
          this.assertStartNotCancelled(entry, latestMeta.id);
          if (!this.profileExists(latestMeta.id)) {
            throw new Error(`Browser profile "${latestMeta.name}" was deleted during start-up.`);
          }
          const owner = this.resolveEffectiveProxyOwner(latestMeta.id, entry);
          this.options.egressProxy.updateContextOwner(
            contextId,
            owner.ownerSessionId,
            owner.projectCwd,
            owner.holderKind,
          );
          this.options.egressProxy.resetContextTaint(contextId);
          return this.launchNamedProcess(latestMeta, contextId, false, proxy.proxyUrl);
        } catch (err) {
          if (this.namedProcesses.get(latestMeta.id)?.contextId !== contextId) {
            await this.options.egressProxy.releaseContextProxy(contextId);
          }
          throw err;
        }
      },
    );
  }

  private launchNamedProcess(
    meta: StoredProfileMeta,
    contextId: string,
    headed: boolean,
    proxyUrl: string,
  ): RunningProfileProcess {
    const installed = meta.engine === "chrome" ? this.resolveHeadedBinary() : undefined;
    const userDataDir = path.join(this.profilesRoot(), meta.id, "user-data");
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });

    const conn = new CdpPipeConnection({
      binary: installed ?? this.resolveBinaryOrThrow(),
      userDataDir,
      proxyUrl,
      proxyBypassList: "<-loopback>",
      headless: !headed,
    });

    const procRec: RunningProfileProcess = {
      profileId: meta.id,
      connection: conn,
      contextId,
      embedded: false,
      host: "external",
      meta,
      proxyUrl,
      headed,
      lastActiveAt: Date.now(),
      idleTimer: null,
    };
    this.namedProcesses.set(meta.id, procRec);

    procRec.unsubClose = conn.onClose(() => {
      if (procRec.replacing) return;
      if (this.namedProcesses.get(meta.id) === procRec) {
        if (procRec.idleTimer) clearTimeout(procRec.idleTimer);
        this.namedProcesses.delete(meta.id);
      }
      void this.options.egressProxy.releaseContextProxy(contextId);
      this.releaseLeaseByProfileId(meta.id);
      this.options.onProfilesChanged?.();
    });

    this.options.onProfilesChanged?.();
    return procRec;
  }

  private scheduleNamedProcessIdleCheck(profileId: string): void {
    const rec = this.namedProcesses.get(profileId);
    if (!rec) return;
    if (rec.idleTimer) {
      clearTimeout(rec.idleTimer);
      rec.idleTimer = null;
    }
    const viewers = this.options.getViewerCountForProfile?.(profileId) ?? 0;
    if (this.leases.has(profileId) || viewers > 0) return;

    const t = setTimeout(() => {
      const curViewers = this.options.getViewerCountForProfile?.(profileId) ?? 0;
      if (!this.leases.has(profileId) && curViewers === 0) {
        void this.stopNamedProcess(profileId);
      }
    }, rec.headed ? Math.min(WINDOW_IDLE_MS, this.idleReapMs) : this.idleReapMs);
    t.unref?.();
    rec.idleTimer = t;
  }

  private async stopNamedProcess(profileId: string): Promise<void> {
    await this.cancelInFlightStart(profileId, `Profile "${profileId}" is stopping.`);
    await this.stopNamedProcessInternal(profileId);
  }

  private async stopNamedProcessInternal(profileId: string): Promise<void> {
    await this.namedProcesses.get(profileId)?.replacing?.catch(() => {});
    const rec = this.namedProcesses.get(profileId);
    if (!rec) return;
    if (rec.idleTimer) clearTimeout(rec.idleTimer);
    rec.unsubClose?.();
    this.namedProcesses.delete(profileId);
    if (rec.embedded) {
      // Never call Browser.close on the shared host connection; dispose only this profile's context
      // (which closes its targets and preserves its persistent data).
      if (rec.connection.isConnected() && rec.browserContextId) {
        await rec.connection
          .send("Target.disposeBrowserContext", { browserContextId: rec.browserContextId })
          .catch(() => {});
      }
    } else {
      await rec.connection.close();
    }
    await this.options.egressProxy.releaseContextProxy(rec.contextId);
  }

  private releaseLeaseByProfileId(profileId: string): void {
    const lease = this.leases.get(profileId);
    if (!lease) return;
    this.leases.delete(profileId);
    try {
      fs.rmSync(lease.lockFilePath, { force: true });
    } catch {
      // ignore
    }
    const waiters = this.leaseWaiters.get(profileId);
    if (waiters && waiters.length > 0) {
      const next = waiters.shift()!;
      if (waiters.length === 0) this.leaseWaiters.delete(profileId);
      next();
    } else {
      this.scheduleNamedProcessIdleCheck(profileId);
    }
    this.options.onProfilesChanged?.();
  }

  /**
   * Acquire an isolated ephemeral context, a forked snapshot context, or a
   * leased named profile context.
   */
  async acquireContext(input: {
    readonly profileSpec?:
      | string
      | { readonly fork: string; readonly snapshotId?: string };
    readonly holderKind: "agent" | "human";
    readonly holderId: string;
    readonly sessionId?: string;
    readonly projectCwd?: string;
    readonly onConflict?: BrowserLeaseConflictPolicy;
    readonly waitTimeoutMs?: number;
    /** Without an explicit or declared profile, use the project's persistent one. */
    readonly persistentDefault?: boolean;
  }): Promise<AcquiredBrowserContext> {
    const projYaml = readProjectBrowserYaml(input.projectCwd);
    if (
      input.persistentDefault &&
      input.projectCwd &&
      !input.profileSpec &&
      !projYaml.defaultProfile
    ) {
      const profileId = await this.ensureProjectDefaultProfile(input.projectCwd);
      try {
        return await this.acquireContext({
          ...input,
          persistentDefault: false,
          profileSpec: profileId,
          onConflict: input.onConflict ?? "fork",
        });
      } catch (err) {
        if (!(err instanceof ProfileCapacityError)) throw err;
        return this.acquireEphemeralContext(input);
      }
    }
    const effectiveSpec =
      input.profileSpec ?? projYaml.defaultProfile ?? "ephemeral";

    // Case 1: Explicit `{ fork: "<profile>" }`
    if (typeof effectiveSpec === "object" && effectiveSpec !== null && "fork" in effectiveSpec) {
      return this.acquireForkContext({
        sourceProfileName: effectiveSpec.fork,
        snapshotId: effectiveSpec.snapshotId,
        holderKind: input.holderKind,
        sessionId: input.sessionId,
        projectCwd: input.projectCwd,
      });
    }

    const specName = String(effectiveSpec).trim() || "ephemeral";

    // Case 2: Ephemeral context (`Target.createBrowserContext`)
    if (specName.toLowerCase() === "ephemeral") {
      return this.acquireEphemeralContext({
        holderKind: input.holderKind,
        sessionId: input.sessionId,
        projectCwd: input.projectCwd,
      });
    }

    // Case 3: Named Profile
    const meta = this.findStoredProfile(specName, input.projectCwd);
    if (!meta) {
      const isDeclared = Boolean(projYaml.profiles?.[specName]);
      if (isDeclared) {
        throw new Error(
          `Project declares browser profile "${specName}", but it has not been created yet. Open Settings > Browser to create it first.`,
        );
      }
      throw new Error(
        `Browser profile "${specName}" not found. Create it first or choose the temporary profile.`,
      );
    }

    const lockFilePath = path.join(this.profilesRoot(), meta.id, "lock");
    const conflictPolicy: BrowserLeaseConflictPolicy = input.onConflict ?? "fail";

    const tryTakeLease = (): ActiveLease | undefined => {
      const held = this.leases.get(meta.id);
      if (held) {
        const sameHuman = input.holderKind === "human" && held.holderKind === "human";
        if (!held.transferable && !sameHuman) return undefined;
        this.transferLease(held, input);
        return held;
      }
      const locked = tryAcquireCrossProcessFileLock(lockFilePath, {
        holderKind: input.holderKind,
        holderId: input.holderId,
        sessionId: input.sessionId,
        acquiredAt: Date.now(),
      });
      if (!locked) return undefined;
      const lease: ActiveLease = {
        leaseId: `lease_${randomUUID().slice(0, 10)}`,
        profileId: meta.id,
        holderKind: input.holderKind,
        holderId: input.holderId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        acquiredAt: Date.now(),
        lockFilePath,
        transferable: false,
      };
      this.leases.set(meta.id, lease);
      this.options.onProfilesChanged?.();
      return lease;
    };

    let lease = tryTakeLease();
    if (!lease) {
      const currentHolder = this.leases.get(meta.id);
      if (conflictPolicy === "fork") {
        return this.acquireForkContext({
          sourceProfileName: meta.name,
          holderKind: input.holderKind,
          sessionId: input.sessionId,
          projectCwd: input.projectCwd,
        });
      }
      if (conflictPolicy === "fail" || currentHolder?.holderKind === "human") {
        const who =
          currentHolder?.holderKind === "human"
            ? "currently occupied by the user"
            : `currently leased by session "${currentHolder?.sessionId ?? currentHolder?.holderId ?? "another instance"}"`;
        throw new Error(
          `Browser profile "${meta.name}" is ${who}. Close that tab or wait for it to finish.`,
        );
      }

      // `wait` policy: queue up to `waitTimeoutMs`
      const waitMs = input.waitTimeoutMs ?? DEFAULT_LEASE_WAIT_MS;
      const deadline = Date.now() + waitMs;
      while (!lease && Date.now() < deadline) {
        const remaining = Math.max(10, deadline - Date.now());
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            const list = this.leaseWaiters.get(meta.id);
            if (list) {
              const idx = list.indexOf(wake);
              if (idx !== -1) list.splice(idx, 1);
            }
            resolve();
          }, remaining);
          const wake = () => {
            clearTimeout(timer);
            resolve();
          };
          const list = this.leaseWaiters.get(meta.id) ?? [];
          list.push(wake);
          this.leaseWaiters.set(meta.id, list);
        });
        lease = tryTakeLease();
      }

      if (!lease) {
        throw new Error(
          `Timed out waiting (${waitMs}ms) for lease on browser profile "${meta.name}".`,
        );
      }
    }

    const capturedLeaseId = lease.leaseId;
    try {
      const procRec = await this.ensureNamedProcess(
        meta,
        input.sessionId,
        input.projectCwd,
        input.holderKind,
      );
      if (this.leases.get(meta.id)?.leaseId !== capturedLeaseId || !this.profileExists(meta.id)) {
        throw new Error(`Browser profile "${meta.name}" is no longer available.`);
      }
      const latestMeta = this.findStoredProfile(meta.id, input.projectCwd);
      if (!latestMeta) {
        throw new Error(`Browser profile "${meta.name}" is no longer available.`);
      }
      latestMeta.lastUsedAt = Date.now();
      this.writeMeta(latestMeta);

      let released = false;
      return {
        contextKey: procRec.contextId,
        connection: procRec.connection,
        ...(procRec.browserContextId ? { browserContextId: procRec.browserContextId } : {}),
        profileName: meta.name,
        profileId: meta.id,
        contextKind: "named",
        host: procRec.host,
        ...(procRec.headed ? { headed: true } : {}),
        ...(procRec.storageHydrationScript
          ? { storageHydrationScript: procRec.storageHydrationScript }
          : {}),
        ...(procRec.pendingHydrationOrigins && procRec.pendingHydrationOrigins.length > 0
          ? { pendingHydrationOrigins: procRec.pendingHydrationOrigins }
          : {}),
        ...(!procRec.embedded && meta.engine === "chrome" && this.resolveHeadedBinary()
          ? { canOpenWindow: true }
          : {}),
        release: async () => {
          if (released) return;
          released = true;
          const active = this.leases.get(meta.id);
          if (active?.leaseId === capturedLeaseId) {
            this.releaseLeaseByProfileId(meta.id);
          }
        },
      };
    } catch (err) {
      if (this.leases.get(meta.id)?.leaseId === capturedLeaseId) {
        this.releaseLeaseByProfileId(meta.id);
      }
      throw err;
    }
  }

  private async acquireEphemeralContext(input: {
    readonly holderKind?: "agent" | "human";
    readonly sessionId?: string;
    readonly projectCwd?: string;
    readonly labelProfileName?: string;
    readonly contextKind?: "ephemeral" | "fork";
    readonly seedSnapshot?: StoredProfileSnapshot;
  }): Promise<AcquiredBrowserContext> {
    const conn = await this.ensureEphemeralHost();
    const contextKey = `${input.contextKind ?? "ephemeral"}:${randomUUID().slice(0, 12)}`;
    const proxy = await this.options.egressProxy.ensureContextProxy({
      contextId: contextKey,
      holderKind: input.holderKind,
      ownerSessionId: input.sessionId,
      projectCwd: input.projectCwd,
    });

    const { browserContextId } = await conn.send<{ browserContextId: string }>(
      "Target.createBrowserContext",
      {
        disposeOnDetach: false,
        proxyServer: proxy.proxyUrl,
        proxyBypassList: "<-loopback>",
      },
    );

    if (this.ephemeralHost?.connection === conn) {
      this.ephemeralHost.activeContexts++;
    }

    let storageHydrationScript: string | undefined;
    if (input.seedSnapshot) {
      if (input.seedSnapshot.cookies.length > 0) {
        await conn.send("Storage.setCookies", {
          browserContextId,
          cookies: input.seedSnapshot.cookies.map((c) => {
            const isSession =
              typeof c.session === "boolean"
                ? c.session
                : typeof c.expires !== "number" || c.expires <= 0;
            return {
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path,
              session: isSession,
              ...(typeof c.hostOnly === "boolean" ? { hostOnly: c.hostOnly } : {}),
              ...(!isSession ? { expires: c.expires } : {}),
              httpOnly: c.httpOnly,
              secure: c.secure,
              ...(c.sameSite ? { sameSite: c.sameSite } : {}),
            };
          }),
        });
      }
      storageHydrationScript = buildStorageHydrationScript(input.seedSnapshot.origins);
    }

    let released = false;
    return {
      contextKey,
      connection: conn,
      browserContextId,
      profileName: input.labelProfileName ?? "ephemeral",
      contextKind: input.contextKind ?? "ephemeral",
      host: conn.managedExternally ? "embedded" : "external",
      ...(storageHydrationScript ? { storageHydrationScript } : {}),
      release: async () => {
        if (released) return;
        released = true;
        if (conn.isConnected()) {
          try {
            await conn.send("Target.disposeBrowserContext", { browserContextId });
          } catch {
            // ignore
          }
        }
        await this.options.egressProxy.releaseContextProxy(contextKey);
        if (this.ephemeralHost?.connection === conn) {
          this.ephemeralHost.activeContexts = Math.max(
            0,
            this.ephemeralHost.activeContexts - 1,
          );
          this.scheduleEphemeralHostIdleCheck();
        }
      },
    };
  }

  private async acquireForkContext(input: {
    readonly sourceProfileName: string;
    readonly snapshotId?: string;
    readonly holderKind?: "agent" | "human";
    readonly sessionId?: string;
    readonly projectCwd?: string;
  }): Promise<AcquiredBrowserContext> {
    const meta = this.findStoredProfile(input.sourceProfileName, input.projectCwd);
    if (!meta) {
      throw new Error(`Cannot fork unknown browser profile "${input.sourceProfileName}".`);
    }

    let snapshot = this.loadSnapshotData(meta.id, input.snapshotId);
    if (!snapshot) {
      // If no snapshot exists yet and the profile is currently not leased, capture an automatic base snapshot
      if (!this.leases.has(meta.id)) {
        const created = await this.createSnapshot(meta.name, {
          projectCwd: input.projectCwd,
          snapshotName: "auto-fork-base",
        });
        snapshot = this.loadSnapshotData(meta.id, created.id);
      } else {
        // Profile is currently leased -> extract live cookies from its running process without disturbing its lease!
        const liveProc = this.namedProcesses.get(meta.id);
        if (liveProc?.connection.isConnected()) {
          snapshot = await this.captureStorageStateFromConnection(
            meta,
            liveProc.connection,
            "live-fork",
            false,
            liveProc.browserContextId,
          );
        }
      }
    }

    return this.acquireEphemeralContext({
      holderKind: input.holderKind,
      sessionId: input.sessionId,
      projectCwd: input.projectCwd,
      labelProfileName: meta.name,
      contextKind: "fork",
      seedSnapshot: snapshot,
    });
  }

  private loadSnapshotData(
    profileId: string,
    snapshotIdOrName?: string,
  ): StoredProfileSnapshot | undefined {
    const dir = this.snapshotsRoot(profileId);
    if (!fs.existsSync(dir)) return undefined;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f): StoredProfileSnapshot | undefined => {
        try {
          return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as StoredProfileSnapshot;
        } catch {
          return undefined;
        }
      })
      .filter((x): x is StoredProfileSnapshot => Boolean(x))
      .sort((a, b) => b.createdAt - a.createdAt);

    if (files.length === 0) return undefined;
    if (!snapshotIdOrName) return files[0];
    return files.find(
      (s) => s.id === snapshotIdOrName || s.name.toLowerCase() === snapshotIdOrName.toLowerCase(),
    );
  }

  listSnapshots(
    profileName: string,
    projectCwd?: string,
  ): readonly BrowserProfileSnapshotView[] {
    const meta = this.findStoredProfile(profileName, projectCwd);
    if (!meta) {
      throw new Error(`Browser profile "${profileName}" not found.`);
    }
    const dir = this.snapshotsRoot(meta.id);
    if (!fs.existsSync(dir)) return [];
    const nowSec = Date.now() / 1000;

    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f): BrowserProfileSnapshotView | undefined => {
        try {
          const s = JSON.parse(
            fs.readFileSync(path.join(dir, f), "utf8"),
          ) as StoredProfileSnapshot;
          const originSet = new Set<string>(s.origins.map((o) => o.origin));
          for (const c of s.cookies) {
            const cleanDom = c.domain.replace(/^\./, "");
            if (cleanDom) originSet.add(`${c.secure ? "https" : "http"}://${cleanDom}`);
          }
          return {
            id: s.id,
            profileId: meta.id,
            profileName: meta.name,
            name: s.name,
            createdAt: s.createdAt,
            origins: [...originSet],
            cookieCount: s.cookies.length,
            ...(s.earliestCookieExpiry !== undefined
              ? { earliestCookieExpiry: s.earliestCookieExpiry }
              : {}),
            possiblyExpired:
              s.earliestCookieExpiry !== undefined && s.earliestCookieExpiry < nowSec,
          } satisfies BrowserProfileSnapshotView;
        } catch {
          return undefined;
        }
      })
      .filter((x): x is BrowserProfileSnapshotView => Boolean(x))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  private async captureStorageStateFromConnection(
    meta: StoredProfileMeta,
    conn: CdpConnection,
    snapshotName: string,
    persistToDisk: boolean,
    browserContextId?: string,
  ): Promise<StoredProfileSnapshot> {
    if (conn.managedExternally && !browserContextId) {
      throw new Error(
        `Missing browserContextId for shared browser host snapshot on profile "${meta.id}".`,
      );
    }
    const cookieRes = await conn.send<{ cookies?: StoredCookieEntry[] }>(
      "Storage.getCookies",
      browserContextId ? { browserContextId } : {},
    );
    const cookies = (cookieRes.cookies ?? []).map((c) => {
      const isSession =
        typeof c.session === "boolean"
          ? c.session
          : typeof c.expires !== "number" || c.expires <= 0;
      return {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || "/",
        ...(typeof c.session === "boolean" ? { session: c.session } : {}),
        ...(typeof c.hostOnly === "boolean" ? { hostOnly: c.hostOnly } : {}),
        expires: isSession ? -1 : typeof c.expires === "number" ? c.expires : -1,
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      };
    });

    // Seed with cached origin localStorage captured before tab closure, then overlay any live open page targets
    const originsMap = new Map<string, StoredOriginStorage>(
      this.readOriginStorageCache(meta.id),
    );
    try {
      const targetsRes = await conn.send<{
        targetInfos?: Array<{
          targetId: string;
          type: string;
          url: string;
          browserContextId?: string;
        }>;
      }>("Target.getTargets", {});
      let anyPageTargetId: string | undefined;
      for (const t of targetsRes.targetInfos ?? []) {
        if (browserContextId && t.browserContextId !== browserContextId) continue;
        if (t.type === "page" && !anyPageTargetId) {
          anyPageTargetId = t.targetId;
        }
        if (t.type !== "page" || !/^https?:\/\//i.test(t.url)) continue;
        try {
          const att = await conn.send<{ sessionId: string }>("Target.attachToTarget", {
            targetId: t.targetId,
            flatten: true,
          });
          const evalRes = await conn.send<{
            result?: {
              value?: {
                origin: string;
                localStorage: Record<string, string>;
                sessionStorage: Record<string, string>;
              };
            };
          }>(
            "Runtime.evaluate",
            {
              expression: `(() => {
                const ls = {};
                for (let i = 0; i < localStorage.length; i++) {
                  const k = localStorage.key(i);
                  if (k !== null) ls[k] = localStorage.getItem(k) ?? "";
                }
                const ss = {};
                for (let i = 0; i < sessionStorage.length; i++) {
                  const k = sessionStorage.key(i);
                  if (k !== null && k !== "__mira_fork_hydrated__") ss[k] = sessionStorage.getItem(k) ?? "";
                }
                return { origin: location.origin, localStorage: ls, sessionStorage: ss };
              })()`,
              returnByValue: true,
            },
            { sessionId: att.sessionId, timeoutMs: 3_000 },
          );
          await conn
            .send("Target.detachFromTarget", { sessionId: att.sessionId })
            .catch(() => {});
          const val = evalRes.result?.value;
          if (
            val?.origin &&
            (Object.keys(val.localStorage).length > 0 ||
              Object.keys(val.sessionStorage).length > 0)
          ) {
            originsMap.set(val.origin, val);
            this.recordOriginStorageCache(meta.id, val);
          }
        } catch {
          // continue
        }
      }

      // Read persisted LevelDB `localStorage` via CDP `DOMStorage.getDOMStorageItems` for visited origins whose tabs are already closed
      const latestMeta = this.findStoredProfile(meta.id, meta.projectPath) ?? meta;
      const missingBoundOrigins = (latestMeta.boundOrigins ?? []).filter(
        (o) => /^https?:\/\//i.test(o) && !originsMap.has(o),
      );
      if (missingBoundOrigins.length > 0) {
        let createdTempTarget = false;
        if (!anyPageTargetId) {
          anyPageTargetId = await createPageTarget(conn, {
            headed: this.namedProcesses.get(meta.id)?.headed,
            ...(browserContextId ? { browserContextId } : {}),
          });
          createdTempTarget = true;
        }
        try {
          const att = await conn.send<{ sessionId: string }>("Target.attachToTarget", {
            targetId: anyPageTargetId,
            flatten: true,
          });
          await conn
            .send("DOMStorage.enable", {}, { sessionId: att.sessionId, timeoutMs: 2_500 })
            .catch(() => {});
          for (const secOrigin of missingBoundOrigins) {
            try {
              const domRes = await conn.send<{ entries?: Array<[string, string]> }>(
                "DOMStorage.getDOMStorageItems",
                {
                  storageId: {
                    securityOrigin: secOrigin,
                    isLocalStorage: true,
                  },
                },
                { sessionId: att.sessionId, timeoutMs: 2_500 },
              );
              const ls: Record<string, string> = {};
              for (const pair of domRes.entries ?? []) {
                if (Array.isArray(pair) && typeof pair[0] === "string") {
                  ls[pair[0]] = String(pair[1] ?? "");
                }
              }
              if (Object.keys(ls).length > 0) {
                originsMap.set(secOrigin, { origin: secOrigin, localStorage: ls });
              }
            } catch {
              // ignore origin without persisted DOMStorage
            }
          }
          await conn
            .send("Target.detachFromTarget", { sessionId: att.sessionId })
            .catch(() => {});
        } finally {
          if (createdTempTarget && anyPageTargetId) {
            await conn
              .send("Target.closeTarget", { targetId: anyPageTargetId })
              .catch(() => {});
          }
        }
      }
    } catch {
      // ignore target enumeration failures
    }

    const positiveExpiries = cookies
      .map((c) => c.expires)
      .filter((e) => typeof e === "number" && e > 0);
    const earliestCookieExpiry =
      positiveExpiries.length > 0 ? Math.min(...positiveExpiries) : undefined;

    const snapId = `snap_${randomUUID().slice(0, 10)}`;
    const snapshot: StoredProfileSnapshot = {
      id: snapId,
      profileId: meta.id,
      profileName: meta.name,
      name: snapshotName.trim() || snapId,
      createdAt: Date.now(),
      cookies,
      origins: [...originsMap.values()],
      ...(earliestCookieExpiry !== undefined ? { earliestCookieExpiry } : {}),
    };

    if (persistToDisk) {
      const snapDir = this.snapshotsRoot(meta.id);
      fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
      const filePath = path.join(snapDir, `${snapId}.json`);
      fs.writeFileSync(filePath, JSON.stringify(snapshot, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.chmodSync(filePath, 0o600);
    }
    return snapshot;
  }

  async createSnapshot(
    profileName: string,
    options?: { readonly projectCwd?: string; readonly snapshotName?: string },
  ): Promise<BrowserProfileSnapshotView> {
    const meta = this.findStoredProfile(profileName, options?.projectCwd);
    if (!meta) {
      throw new Error(`Browser profile "${profileName}" not found.`);
    }

    // If profile process is already running, read from it directly; otherwise acquire temporary lease
    const running = this.namedProcesses.get(meta.id);
    let snap: StoredProfileSnapshot;
    if (running?.connection.isConnected()) {
      snap = await this.captureStorageStateFromConnection(
        meta,
        running.connection,
        options?.snapshotName ?? `snap-${new Date().toISOString().slice(0, 19)}`,
        true,
        running.browserContextId,
      );
      if (running.embedded && snap.cookies.length > 0) {
        this.clearSignInRequired(meta.id);
      }
    } else {
      const ctx = await this.acquireContext({
        profileSpec: meta.name,
        holderKind: "human",
        holderId: "snapshot",
        projectCwd: options?.projectCwd,
        onConflict: "fail",
      });
      try {
        snap = await this.captureStorageStateFromConnection(
          meta,
          ctx.connection,
          options?.snapshotName ?? `snap-${new Date().toISOString().slice(0, 19)}`,
          true,
          ctx.browserContextId,
        );
        if (ctx.host === "embedded" && snap.cookies.length > 0) {
          this.clearSignInRequired(meta.id);
        }
      } finally {
        await ctx.release();
      }
    }

    this.options.onProfilesChanged?.();
    const view = this.listSnapshots(meta.name, options?.projectCwd).find(
      (s) => s.id === snap.id,
    );
    if (!view) throw new Error("Snapshot written, but failed listing snapshot metadata.");
    return view;
  }

  async restoreSnapshot(
    profileName: string,
    snapshotIdOrName?: string,
    options?: { readonly projectCwd?: string },
  ): Promise<BrowserProfileSnapshotView> {
    const meta = this.findStoredProfile(profileName, options?.projectCwd);
    if (!meta) {
      throw new Error(`Browser profile "${profileName}" not found.`);
    }
    const snap = this.loadSnapshotData(meta.id, snapshotIdOrName);
    if (!snap) {
      throw new Error(
        snapshotIdOrName
          ? `Snapshot "${snapshotIdOrName}" not found for profile "${meta.name}".`
          : `No snapshots available for profile "${meta.name}".`,
      );
    }

    await this.applySnapshotToProfile(meta, snap, options);

    const view = this.listSnapshots(meta.name, options?.projectCwd).find(
      (s) => s.id === snap.id,
    )!;
    return view;
  }

  private async applySnapshotToProfile(
    meta: StoredProfileMeta,
    snap: StoredProfileSnapshot,
    options?: { readonly projectCwd?: string },
  ): Promise<void> {
    const ctx = await this.acquireContext({
      profileSpec: meta.name,
      holderKind: "human",
      holderId: "restore-snapshot",
      projectCwd: options?.projectCwd,
      onConflict: "fail",
    });

    try {
      if (ctx.connection.managedExternally && !ctx.browserContextId) {
        throw new Error(
          `Missing browserContextId for shared browser host restore on profile "${meta.id}".`,
        );
      }
      const ctxParams = ctx.browserContextId ? { browserContextId: ctx.browserContextId } : {};
      await ctx.connection.send("Network.clearBrowserCookies", ctxParams).catch(() => {
        // Fallback via temporary page target if browser-level Network domain isn't enabled
      });
      await ctx.connection.send("Storage.clearCookies", ctxParams);
      if (snap.cookies.length > 0) {
        await ctx.connection.send("Storage.setCookies", {
          ...ctxParams,
          cookies: snap.cookies.map((c) => {
            const isSession =
              typeof c.session === "boolean"
                ? c.session
                : typeof c.expires !== "number" || c.expires <= 0;
            return {
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path || "/",
              session: isSession,
              ...(typeof c.hostOnly === "boolean" ? { hostOnly: c.hostOnly } : {}),
              ...(!isSession ? { expires: c.expires } : {}),
              httpOnly: c.httpOnly,
              secure: c.secure,
              ...(c.sameSite ? { sameSite: c.sameSite } : {}),
            };
          }),
        });
      }

      const origins = snap.origins.filter((o) => /^https?:\/\//i.test(o.origin));
      const failed = await this.writeLocalStorage(ctx, origins);
      for (const orig of origins) {
        if (failed.includes(orig.origin)) continue;
        this.recordOriginStorageCache(meta.id, orig);
        // Data still waiting to be carried over is older than the snapshot.
        this.markMigrationOriginApplied(meta.id, orig.origin);
      }
      if (failed.length > 0) {
        throw new Error(
          `Restored cookies, but not the localStorage of: ${failed.join(", ")}. Try the restore again.`,
        );
      }
      if (ctx.host === "embedded") {
        this.clearSignInRequired(meta.id);
      }
    } finally {
      await ctx.release();
    }
  }

  /**
   * Replaces the localStorage of each origin and returns the origins that failed.
   * localStorage can only be written from a page of that origin, so a temporary page
   * opens each one with an empty document served here. Nothing is requested from the site.
   */
  private async writeLocalStorage(
    ctx: AcquiredBrowserContext,
    origins: readonly StoredOriginStorage[],
  ): Promise<string[]> {
    if (origins.length === 0) return [];
    const conn = ctx.connection;
    const failed: string[] = [];
    const targetId = await createPageTarget(conn, {
      headed: ctx.headed,
      ...(ctx.browserContextId ? { browserContextId: ctx.browserContextId } : {}),
    });
    let unsubscribe: (() => void) | undefined;
    try {
      const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      unsubscribe = conn.onEvent((ev) => {
        if (ev.sessionId !== sessionId || ev.method !== "Fetch.requestPaused") return;
        void conn
          .send(
            "Fetch.fulfillRequest",
            {
              requestId: ev.params?.requestId,
              responseCode: 200,
              responseHeaders: [{ name: "Content-Type", value: "text/html" }],
              body: "",
            },
            { sessionId },
          )
          .catch(() => {});
      });
      await conn.send("Network.enable", {}, { sessionId });
      await conn.send("Network.setBypassServiceWorker", { bypass: true }, { sessionId });
      await conn.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, { sessionId });
      for (const { origin, localStorage } of origins) {
        try {
          await conn.send("Page.navigate", { url: `${origin}/` }, { sessionId, timeoutMs: 5_000 });
          const res = await conn.send<{ result?: { value?: boolean } }>(
            "Runtime.evaluate",
            {
              expression: `(() => {
                if (location.origin !== ${JSON.stringify(origin)}) return false;
                localStorage.clear();
                for (const [k, v] of Object.entries(${JSON.stringify(localStorage)})) {
                  localStorage.setItem(k, v);
                }
                return true;
              })()`,
              returnByValue: true,
            },
            { sessionId, timeoutMs: 5_000 },
          );
          if (res.result?.value !== true) failed.push(origin);
        } catch {
          failed.push(origin);
        }
      }
    } finally {
      unsubscribe?.();
      await conn.send("Target.closeTarget", { targetId }).catch(() => {});
    }
    return failed;
  }

  notifyViewerCountChanged(profileId: string | undefined): void {
    if (!profileId) return;
    this.scheduleNamedProcessIdleCheck(profileId);
  }

  async disposeAll(): Promise<void> {
    for (const entry of this.startingProfiles.values()) {
      entry.cancelled = true;
      entry.cancelReason = entry.cancelReason ?? "Browser service is disposing.";
      entry.abortController.abort();
    }
    for (const ctrl of this.activeMigrationControllers.values()) {
      ctrl.abort();
    }
    if (this.startingProfiles.size > 0) {
      await Promise.allSettled([...this.startingProfiles.values()].map((e) => e.promise));
    }
    if (this.activeMigrationCleanups.size > 0) {
      await Promise.allSettled([...this.activeMigrationCleanups]);
    }
    for (const profileId of [...this.leases.keys()]) {
      this.releaseLeaseByProfileId(profileId);
    }
    for (const profileId of [...this.namedProcesses.keys()]) {
      await this.stopNamedProcess(profileId);
    }
    if (this.ephemeralHost) {
      const host = this.ephemeralHost;
      if (host.idleTimer) clearTimeout(host.idleTimer);
      this.ephemeralHost = null;
      if (!host.connection.managedExternally) {
        await host.connection.close();
      }
    }
  }
}
