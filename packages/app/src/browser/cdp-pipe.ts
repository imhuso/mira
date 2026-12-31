import {
  execFile,
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import type { BrowserEngineStatus } from "@mira/ui-api";
import { resolveMiraHomeDir } from "../mira-config.ts";
import { killProcessGroup } from "../process-tree.ts";

const execFileAsync = promisify(execFile);

export const PINNED_CFT_VERSION = "159.0.8154.112";

const COMMAND_TIMEOUT_MS = 10_000;
/** Commands sent before the browser first responds also wait for it to start, which is slow on a busy machine. */
const STARTUP_COMMAND_TIMEOUT_MS = 30_000;

export interface CdpEventMessage {
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
}

export interface CdpConnection {
  readonly kind: "pipe" | "ws" | "browser-host";
  readonly pid?: number;
  /**
   * Owned by an external browser host rather than launched by Core:
   * Core never closes it when idle and migrates live tabs back to
   * self-launched Chrome if it disconnects.
   */
  readonly managedExternally?: boolean;
  /** The connected host can display its page targets natively in the UI. */
  readonly supportsNativeView?: boolean;
  /** The connected host supports isolated persistent browser contexts keyed by profile id. */
  readonly supportsPersistentContexts?: boolean;
  /** The connected host can hand over pages opened by a page (`Target.allowPopups`). */
  readonly supportsPopupTabs?: boolean;
  isConnected(): boolean;
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly sessionId?: string; readonly timeoutMs?: number },
  ): Promise<T>;
  onEvent(listener: (ev: CdpEventMessage) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): Promise<void>;
}

interface PendingCdpCommand {
  readonly method: string;
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface LaunchPipeChromeOptions {
  readonly binary: string;
  readonly userDataDir: string;
  readonly proxyUrl?: string;
  readonly proxyBypassList?: string;
  readonly extraArgs?: readonly string[];
  readonly headless?: boolean;
  /**
   * Skip the macOS system keychain ("Chrome Safe Storage"). Only for throwaway
   * profiles: a missing keychain otherwise pops a system dialog, and cookies of
   * persistent profiles encrypted with the real key would become unreadable.
   * Test runs force it for every launch with `MIRA_BROWSER_MOCK_KEYCHAIN=1`.
   */
  readonly useMockKeychain?: boolean;
}

/**
 * Ensure `<userDataDir>/Default/Preferences` disables non-proxied WebRTC UDP
 * before Chrome boots (CLI flag alone is ignored by Chromium).
 */
export function ensureWebRtcPreferencesLocked(userDataDir: string): void {
  const defaultDir = path.join(userDataDir, "Default");
  fs.mkdirSync(defaultDir, { recursive: true });
  const prefPath = path.join(defaultDir, "Preferences");
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(prefPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(prefPath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }
  const prevWebrtc =
    existing.webrtc && typeof existing.webrtc === "object" && !Array.isArray(existing.webrtc)
      ? (existing.webrtc as Record<string, unknown>)
      : {};
  const prevGlic =
    existing.glic && typeof existing.glic === "object" && !Array.isArray(existing.glic)
      ? (existing.glic as Record<string, unknown>)
      : {};
  const updated = {
    ...existing,
    webrtc: {
      ...prevWebrtc,
      ip_handling_policy: "disable_non_proxied_udp",
      multiple_routes_enabled: false,
      nonproxied_udp_enabled: false,
    },
    glic: {
      ...prevGlic,
      launcher_enabled: false,
      pinned_to_tabstrip: false,
    },
  };
  fs.writeFileSync(prefPath, JSON.stringify(updated), "utf8");

  // Disable Chromium 135+ macOS status-bar search / Glic launcher icon & background tray mode in Local State.
  const localStatePath = path.join(userDataDir, "Local State");
  let localState: Record<string, unknown> = {};
  if (fs.existsSync(localStatePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        localState = parsed as Record<string, unknown>;
      }
    } catch {
      localState = {};
    }
  }
  const prevLocalGlic =
    localState.glic && typeof localState.glic === "object" && !Array.isArray(localState.glic)
      ? (localState.glic as Record<string, unknown>)
      : {};
  const prevBg =
    localState.background_mode &&
    typeof localState.background_mode === "object" &&
    !Array.isArray(localState.background_mode)
      ? (localState.background_mode as Record<string, unknown>)
      : {};
  fs.writeFileSync(
    localStatePath,
    JSON.stringify({
      ...localState,
      glic: { ...prevLocalGlic, launcher_enabled: false },
      background_mode: { ...prevBg, enabled: false },
    }),
    "utf8",
  );
}

/**
 * Clean up stale `SingletonLock` / `SingletonSocket` / `SingletonCookie` symlinks
 * left behind if a previous Chrome process crashed or was SIGKILLed.
 */
export function cleanupStaleSingletonLocks(userDataDir: string): void {
  const lockPath = path.join(userDataDir, "SingletonLock");
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return;
  }
  if (!stat) return;

  let stale = true;
  if (stat.isSymbolicLink()) {
    try {
      const target = fs.readlinkSync(lockPath); // format: "<hostname>-<pid>"
      const dashIdx = target.lastIndexOf("-");
      const pid = dashIdx >= 0 ? Number(target.slice(dashIdx + 1)) : Number.NaN;
      if (Number.isInteger(pid) && pid > 0) {
        let alive = false;
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
        if (alive) {
          // Verify whether that PID actually holds this userDataDir
          try {
            const psOut = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
              encoding: "utf8",
              timeout: 1500,
            });
            if (psOut.includes(userDataDir)) {
              // Orphan Chrome from this exact profile -> kill its process group
              try {
                process.kill(-pid, "SIGKILL");
              } catch {
                try {
                  process.kill(pid, "SIGKILL");
                } catch {
                  // ignore
                }
              }
            }
          } catch {
            // ps failed -> treat lock as stale
          }
        }
      }
    } catch {
      stale = true;
    }
  }

  if (stale) {
    for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
      try {
        fs.rmSync(path.join(userDataDir, name), { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export function buildPipeChromeArgs(
  options: LaunchPipeChromeOptions,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const isHeadlessShell = path
    .basename(options.binary)
    .toLowerCase()
    .includes("headless-shell");
  const args: string[] = [];
  const headed = options.headless === false;
  if (headed) {
    // Background window: never opens or focuses a window on boot, and keeps
    // rendering while fully covered or off-screen so the screencast stays live.
    args.push(
      "--no-startup-window",
      "--window-position=-32000,-32000",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      "--disable-background-timer-throttling",
    );
  } else {
    args.push(isHeadlessShell ? "--headless" : "--headless=new");
  }
  args.push(
    "--remote-debugging-pipe",
    `--user-data-dir=${options.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-background-mode",
    "--disable-component-update",
    "--disable-domain-reliability",
    "--disable-client-side-phishing-detection",
    "--safebrowsing-disable-auto-update",
    "--no-pings",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    // The last three stop Chrome calling Google on its own (AI Mode eligibility, the search
    // preconnect, the Safe Browsing lookup key); each would raise a site approval card.
    "--disable-features=OptimizationHints,MediaRouter,Translate,AutofillServerCommunication,PasswordLeakDetection,Glic,GlicWarming,GlicFreWarming,GlicSidePanel,GlicActor,ContextualCueing,AimEnabled,PreconnectToSearch,SafeBrowsingHashPrefixRealTimeLookups",
    // No accounts.google.com/ListAccounts until the profile holds a Google sign-in cookie.
    "--enable-features=SkipListAccountsWithoutGaiaCookies",
    "--mute-audio",
    "--window-size=1280,800",
  );
  if (options.proxyUrl) {
    args.push(`--proxy-server=${options.proxyUrl}`);
    args.push(`--proxy-bypass-list=${options.proxyBypassList ?? "<-loopback>"}`);
  }
  if (options.extraArgs) {
    args.push(...options.extraArgs);
  }
  const mockKeychain = options.useMockKeychain || env.MIRA_BROWSER_MOCK_KEYCHAIN === "1";
  if (mockKeychain && platform === "darwin") {
    args.push("--use-mock-keychain");
  }
  if (!headed) {
    args.push("about:blank");
  }
  return args;
}

export class CdpPipeConnection implements CdpConnection {
  readonly kind = "pipe" as const;
  readonly pid?: number;
  private readonly proc: ChildProcess;
  private readonly pipeWrite: Writable;
  private readonly pipeRead: Readable;
  private nextId = 1;
  private closed = false;
  private started = false;
  private readBuf = Buffer.alloc(0);
  private readonly pending = new Map<number, PendingCdpCommand>();
  private readonly eventListeners = new Set<(ev: CdpEventMessage) => void>();
  private readonly closeListeners = new Set<() => void>();

  constructor(options: LaunchPipeChromeOptions) {
    fs.mkdirSync(options.userDataDir, { recursive: true });
    cleanupStaleSingletonLocks(options.userDataDir);
    ensureWebRtcPreferencesLocked(options.userDataDir);

    const args = buildPipeChromeArgs(options);

    const proc = spawn(options.binary, args, {
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    this.pid = proc.pid;

    const pw = proc.stdio[3] as Writable | null;
    const pr = proc.stdio[4] as Readable | null;
    if (!pw || !pr) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      throw new Error("Failed to open --remote-debugging-pipe file descriptors (fd 3/4).");
    }
    this.pipeWrite = pw;
    this.pipeRead = pr;

    // Drain stderr so Chrome never deadlocks on a full OS pipe buffer.
    proc.stderr?.on("error", () => {});
    proc.stderr?.resume();

    this.pipeRead.on("data", (chunk: Buffer) => this.handleData(chunk));
    this.pipeRead.on("error", () => this.handleClosed());
    this.pipeWrite.on("error", () => this.handleClosed());
    proc.once("exit", () => this.handleClosed());
    proc.once("error", () => this.handleClosed());
  }

  isConnected(): boolean {
    return !this.closed && this.proc.exitCode === null;
  }

  private handleData(chunk: Buffer): void {
    this.started = true;
    this.readBuf = Buffer.concat([this.readBuf, Buffer.from(chunk)]);
    let idx = this.readBuf.indexOf(0);
    while (idx !== -1) {
      const raw = this.readBuf.subarray(0, idx).toString("utf8");
      this.readBuf = this.readBuf.subarray(idx + 1);
      if (raw.length > 0) {
        try {
          const msg = JSON.parse(raw) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            sessionId?: string;
            result?: unknown;
            error?: { code?: number; message?: string; data?: string };
          };
          if (typeof msg.id === "number") {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              clearTimeout(p.timer);
              if (msg.error) {
                const detail = msg.error.data
                  ? `${msg.error.message ?? "CDP error"} (${msg.error.data})`
                  : (msg.error.message ?? "CDP error");
                p.reject(new Error(detail));
              } else {
                p.resolve(msg.result ?? {});
              }
            }
          } else if (typeof msg.method === "string") {
            const ev: CdpEventMessage = {
              method: msg.method,
              ...(msg.params ? { params: msg.params } : {}),
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            };
            for (const fn of this.eventListeners) {
              try {
                fn(ev);
              } catch {
                // isolate listener errors
              }
            }
          }
        } catch {
          // ignore malformed frame
        }
      }
      idx = this.readBuf.indexOf(0);
    }
  }

  private handleClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error(`CDP pipe closed while waiting for "${p.method}"`));
    }
    for (const fn of this.closeListeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    options?: { readonly sessionId?: string; readonly timeoutMs?: number },
  ): Promise<T> {
    if (!this.isConnected()) {
      return Promise.reject(new Error(`CDP pipe is not connected ("${method}")`));
    }
    const id = this.nextId++;
    const timeoutMs =
      options?.timeoutMs ?? (this.started ? COMMAND_TIMEOUT_MS : STARTUP_COMMAND_TIMEOUT_MS);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      const payload = options?.sessionId
        ? JSON.stringify({ id, method, params, sessionId: options.sessionId })
        : JSON.stringify({ id, method, params });
      this.pipeWrite.write(`${payload}\0`);
    });
  }

  onEvent(listener: (ev: CdpEventMessage) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    const pid = this.proc.pid;
    try {
      await this.send("Browser.close", {}, { timeoutMs: 2_000 });
    } catch {
      // fall through to kill
    }
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        if (pid) {
          try {
            killProcessGroup(pid, "SIGKILL");
          } catch {
            try {
              this.proc.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }
        resolve();
      }, 3_000);
      killTimer.unref?.();
      this.proc.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
    });
    this.handleClosed();
  }
}

/**
 * WebSocket-based CDP connection used ONLY when local user explicitly enables
 * external `cdpUrl` debugging in settings or in mock CDP unit tests.
 */
export class CdpWebSocketConnection implements CdpConnection {
  readonly kind = "ws" as const;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCdpCommand>();
  private readonly eventListeners = new Set<(ev: CdpEventMessage) => void>();
  private readonly closeListeners = new Set<() => void>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      try {
        const msg = JSON.parse(raw) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
          sessionId?: string;
          result?: unknown;
          error?: { message?: string; data?: string };
        };
        if (typeof msg.id === "number") {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) {
              p.reject(new Error(msg.error.message ?? "CDP error"));
            } else {
              p.resolve(msg.result ?? {});
            }
          }
        } else if (typeof msg.method === "string") {
          const event: CdpEventMessage = {
            method: msg.method,
            ...(msg.params ? { params: msg.params } : {}),
            ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
          };
          for (const fn of this.eventListeners) {
            try {
              fn(event);
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
    });
    ws.addEventListener("close", () => this.handleClosed());
    ws.addEventListener("error", () => this.handleClosed());
  }

  static async connect(cdpEndpointOrWsUrl: string): Promise<CdpWebSocketConnection> {
    let wsUrl = cdpEndpointOrWsUrl.trim();
    if (/^https?:\/\//i.test(wsUrl)) {
      const base = wsUrl.replace(/\/+$/, "");
      const verRes = await fetch(`${base}/json/version`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!verRes.ok) {
        throw new Error(`CDP /json/version returned HTTP ${verRes.status}`);
      }
      const ver = (await verRes.json()) as { webSocketDebuggerUrl?: string };
      if (!ver.webSocketDebuggerUrl) {
        throw new Error("CDP /json/version missing webSocketDebuggerUrl");
      }
      wsUrl = ver.webSocketDebuggerUrl;
    }

    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const sock = new WebSocket(wsUrl);
      let opened = false;
      const timer = setTimeout(() => {
        if (!opened) {
          try {
            sock.close();
          } catch {
            // ignore
          }
          reject(new Error(`Timed out connecting to CDP WebSocket ${wsUrl}`));
        }
      }, 6_000);
      timer.unref?.();
      sock.addEventListener("open", () => {
        opened = true;
        clearTimeout(timer);
        resolve(sock);
      });
      sock.addEventListener("error", () => {
        if (!opened) {
          clearTimeout(timer);
          reject(new Error(`Failed connecting to CDP WebSocket ${wsUrl}`));
        }
      });
    });

    return new CdpWebSocketConnection(ws);
  }

  isConnected(): boolean {
    return !this.closed && Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  private handleClosed(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error(`CDP WebSocket closed while waiting for "${p.method}"`));
    }
    this.ws = null;
    for (const fn of this.closeListeners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    options?: { readonly sessionId?: string; readonly timeoutMs?: number },
  ): Promise<T> {
    if (!this.isConnected() || !this.ws) {
      return Promise.reject(new Error(`CDP WebSocket is not connected ("${method}")`));
    }
    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs ?? 10_000;
    const ws = this.ws;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        method,
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      ws.send(
        JSON.stringify(
          options?.sessionId
            ? { id, method, params, sessionId: options.sessionId }
            : { id, method, params },
        ),
      );
    });
  }

  onEvent(listener: (ev: CdpEventMessage) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  async close(): Promise<void> {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }
    this.handleClosed();
  }
}

export function resolveCftPlatformKey(): "mac-arm64" | "mac-x64" | "linux64" | "win64" {
  if (process.platform === "darwin") {
    return process.arch === "arm64" ? "mac-arm64" : "mac-x64";
  }
  if (process.platform === "win32") {
    return "win64";
  }
  return "linux64";
}

export function resolveManagedCftBinaryPath(
  miraHome = resolveMiraHomeDir(),
  version = PINNED_CFT_VERSION,
): string {
  const baseDir = path.join(miraHome, "browser", "chrome", version);
  const plat = resolveCftPlatformKey();
  if (plat === "mac-arm64" || plat === "mac-x64") {
    return path.join(
      baseDir,
      `chrome-${plat}`,
      "Google Chrome for Testing.app",
      "Contents",
      "MacOS",
      "Google Chrome for Testing",
    );
  }
  if (plat === "win64") {
    return path.join(baseDir, "chrome-win64", "chrome.exe");
  }
  return path.join(baseDir, "chrome-linux64", "chrome");
}

function findCachedChromeForTesting(): string | undefined {
  const home = os.homedir();
  const candidates: string[] = [];
  if (process.platform === "darwin") {
    const pwRoot = path.join(home, "Library", "Caches", "ms-playwright");
    if (fs.existsSync(pwRoot)) {
      try {
        // Prefer dedicated `chrome-headless-shell` first: zero macOS AppKit / NSStatusBar / Dock icon pollution
        // and no macOS window-occlusion compositor throttling.
        const headlessDirs = fs
          .readdirSync(pwRoot)
          .filter((d) => d.startsWith("chromium_headless_shell-"))
          .sort()
          .reverse();
        const hsPlat =
          process.arch === "arm64"
            ? "chrome-headless-shell-mac-arm64"
            : "chrome-headless-shell-mac-x64";
        for (const d of headlessDirs) {
          candidates.push(path.join(pwRoot, d, hsPlat, "chrome-headless-shell"));
        }

        const dirs = fs
          .readdirSync(pwRoot)
          .filter((d) => d.startsWith("chromium-"))
          .sort()
          .reverse();
        const plat = process.arch === "arm64" ? "chrome-mac-arm64" : "chrome-mac-x64";
        for (const d of dirs) {
          candidates.push(
            path.join(
              pwRoot,
              d,
              plat,
              "Google Chrome for Testing.app",
              "Contents",
              "MacOS",
              "Google Chrome for Testing",
            ),
          );
        }
      } catch {
        // ignore
      }
    }
    candidates.push(
      "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    );
  } else if (process.platform === "linux") {
    const pwRoot = path.join(home, ".cache", "ms-playwright");
    if (fs.existsSync(pwRoot)) {
      try {
        const headlessDirs = fs
          .readdirSync(pwRoot)
          .filter((d) => d.startsWith("chromium_headless_shell-"))
          .sort()
          .reverse();
        for (const d of headlessDirs) {
          candidates.push(
            path.join(pwRoot, d, "chrome-headless-shell-linux64", "chrome-headless-shell"),
          );
        }
      } catch {
        // ignore
      }
    }
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

export function findSystemChromiumBinary(): string | undefined {
  for (const envVar of ["CHROME_PATH", "CHROMIUM_PATH", "BROWSER_BINARY"]) {
    const custom = process.env[envVar]?.trim();
    if (custom && fs.existsSync(custom)) return custom;
  }
  if (process.platform === "darwin") {
    for (const c of [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ]) {
      if (fs.existsSync(c)) return c;
    }
  } else if (process.platform === "win32") {
    const prefixes = [
      process.env["PROGRAMFILES"],
      process.env["PROGRAMFILES(X86)"],
      process.env["LOCALAPPDATA"],
    ].filter((x): x is string => Boolean(x));
    for (const p of prefixes) {
      for (const s of [
        "Google\\Chrome\\Application\\chrome.exe",
        "Microsoft\\Edge\\Application\\msedge.exe",
        "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      ]) {
        const full = path.join(p, s);
        if (fs.existsSync(full)) return full;
      }
    }
  } else {
    // Non-blocking PATH lookup (no `which` subprocess on the Core event loop).
    const g = globalThis as {
      readonly Bun?: { readonly which?: (bin: string) => string | null };
    };
    const pathDirs = (process.env.PATH ?? "")
      .split(path.delimiter)
      .map((d) => d.trim())
      .filter(Boolean);
    for (const cmd of [
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "microsoft-edge",
      "brave-browser",
    ]) {
      if (typeof g.Bun?.which === "function") {
        const found = g.Bun.which(cmd);
        if (found) return found;
        continue;
      }
      for (const dir of pathDirs) {
        const candidate = path.join(dir, cmd);
        try {
          if (fs.statSync(candidate).isFile()) {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
          }
        } catch {
          // continue
        }
      }
    }
  }
  return undefined;
}

export function resolvePreferredBrowserBinary(miraHome = resolveMiraHomeDir()): {
  readonly binary?: string;
  readonly kind: "cft" | "system" | "none";
} {
  const managed = resolveManagedCftBinaryPath(miraHome);
  if (fs.existsSync(managed)) {
    return { binary: managed, kind: "cft" };
  }
  const cachedCft = findCachedChromeForTesting();
  if (cachedCft) {
    return { binary: cachedCft, kind: "cft" };
  }
  const sys = findSystemChromiumBinary();
  if (sys) {
    return { binary: sys, kind: "system" };
  }
  return { kind: "none" };
}

/** Parked window placement; macOS clamps it to the edge of the nearest display. */
export const PARKED_WINDOW_BOUNDS = { left: -32000, top: 32000, width: 500, height: 375 } as const;

/** Opens a page target; headed engines get their own parked, unfocused window. */
export async function createPageTarget(
  connection: CdpConnection,
  options: { readonly headed?: boolean; readonly browserContextId?: string } = {},
): Promise<string> {
  const { targetId } = await connection.send<{ targetId: string }>("Target.createTarget", {
    url: "about:blank",
    ...(options.browserContextId ? { browserContextId: options.browserContextId } : {}),
    ...(options.headed ? { newWindow: true, background: true, ...PARKED_WINDOW_BOUNDS } : {}),
  });
  return targetId;
}

/**
 * Installed browser for persistent profiles, run as a real background window.
 * macOS only: background capture and focus behavior are verified there; other
 * platforms keep the headless engine.
 */
export function resolveHeadedBrowserBinary(
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return platform === "darwin" ? findSystemChromiumBinary() : undefined;
}

export function probeBinaryVersion(binary: string | undefined): string | undefined {
  if (!binary || !fs.existsSync(binary)) return undefined;
  try {
    const res = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 2000 });
    if (res.status === 0 && res.stdout.trim()) {
      return res.stdout.trim();
    }
  } catch {
    // ignore
  }
  return undefined;
}

export interface InstallCftOptions {
  readonly miraHome?: string;
  readonly version?: string;
  readonly downloadUrl?: string;
  readonly expectedSha256?: string;
}

export async function installManagedChromeForTesting(
  options: InstallCftOptions = {},
): Promise<BrowserEngineStatus> {
  const miraHome = options.miraHome ?? resolveMiraHomeDir();
  const version = options.version ?? PINNED_CFT_VERSION;
  const plat = resolveCftPlatformKey();
  const targetBin = resolveManagedCftBinaryPath(miraHome, version);
  const versionDir = path.join(miraHome, "browser", "chrome", version);

  if (fs.existsSync(targetBin)) {
    return getBrowserEngineStatus({ miraHome, managedVersion: version });
  }

  const downloadUrl =
    options.downloadUrl ??
    `https://storage.googleapis.com/chrome-for-testing-public/${version}/${plat}/chrome-${plat}.zip`;

  await fs.promises.mkdir(versionDir, { recursive: true });
  const tmpZip = path.join(versionDir, `chrome-${plat}-${Date.now()}.zip`);

  try {
    const res = await fetch(downloadUrl, { signal: AbortSignal.timeout(300_000) });
    if (!res.ok) {
      throw new Error(`Failed downloading Chrome for Testing (${res.status} ${res.statusText})`);
    }
    const hash = createHash("sha256");
    const handle = await fs.promises.open(tmpZip, "w");
    try {
      if (res.body) {
        for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
          const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          hash.update(buf);
          await handle.write(buf);
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        hash.update(buf);
        await handle.write(buf);
      }
    } finally {
      await handle.close();
    }
    const actualSha256 = hash.digest("hex");
    if (
      options.expectedSha256 &&
      actualSha256.toLowerCase() !== options.expectedSha256.trim().toLowerCase()
    ) {
      throw new Error(
        `SHA-256 mismatch for Chrome for Testing archive (expected ${options.expectedSha256}, got ${actualSha256})`,
      );
    }

    if (process.platform === "win32") {
      await execFileAsync(
        "powershell",
        [
          "-NoProfile",
          "-Command",
          "Expand-Archive -Force -LiteralPath $env:MIRA_CFT_ZIP -DestinationPath $env:MIRA_CFT_DEST",
        ],
        {
          timeout: 120_000,
          env: {
            ...process.env,
            MIRA_CFT_ZIP: tmpZip,
            MIRA_CFT_DEST: versionDir,
          },
        },
      );
    } else {
      await execFileAsync("unzip", ["-q", "-o", tmpZip, "-d", versionDir], {
        timeout: 120_000,
      });
    }
    await fs.promises.writeFile(
      path.join(versionDir, "install-meta.json"),
      JSON.stringify({ version, platform: plat, sha256: actualSha256, installedAt: Date.now() }),
      "utf8",
    );
  } finally {
    try {
      await fs.promises.rm(tmpZip, { force: true });
    } catch {
      // ignore
    }
  }

  if (!fs.existsSync(targetBin)) {
    throw new Error(`Chrome for Testing extracted, but expected binary not found at ${targetBin}`);
  }
  return getBrowserEngineStatus({ miraHome, managedVersion: version });
}

export function getBrowserEngineStatus(options?: {
  readonly miraHome?: string;
  readonly managedVersion?: string;
  readonly externalCdpEnabled?: boolean;
  readonly externalCdpUrl?: string;
}): BrowserEngineStatus {
  const miraHome = options?.miraHome ?? resolveMiraHomeDir();
  const managedVersion = options?.managedVersion ?? PINNED_CFT_VERSION;
  const managedPath = resolveManagedCftBinaryPath(miraHome, managedVersion);
  const managedInstalled = fs.existsSync(managedPath);
  const preferred = resolvePreferredBrowserBinary(miraHome);
  const version = probeBinaryVersion(preferred.binary);
  return {
    ...(preferred.binary ? { activeBinary: preferred.binary } : {}),
    activeKind: preferred.kind,
    ...(version ? { version } : {}),
    managedVersion,
    managedInstalled,
    ...(managedInstalled ? { managedPath } : {}),
    externalCdpEnabled: Boolean(options?.externalCdpEnabled),
    ...(options?.externalCdpUrl ? { externalCdpUrl: options.externalCdpUrl } : {}),
  };
}
