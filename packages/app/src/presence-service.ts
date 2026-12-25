import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Kernel, Unsubscribe } from "@mira/kernel";
import type { Store } from "@mira/store-api";
import type { LayeredConfigService } from "./config/index.ts";

export const PRESENCE_SERVICE_NAME = "presence";
export const PRESENCE_CHANGED_TOPIC = "presence.changed";
export const DEFAULT_PRESENCE_AWAY_AFTER_MINUTES = 10;
const SYSTEM_POLL_INTERVAL_MS = 60_000;
const SYSTEM_POLL_AWAY_INTERVAL_MS = 180_000;
const MANUAL_OVERRIDE_KV_KEY = "presence:manualOverride";

export type PresenceState = "present" | "away";
export type PresenceSource = "manual" | "system" | "default";
export type PresenceModeInput = "present" | "away" | "auto";

/**
 * One sample of the OS activity signal. `idleMs` is time since the last
 * keyboard/mouse input; `displayAsleep` is true when every display is powered
 * off (screen-off, lock screen after its dim timeout, closed lid).
 */
export interface SystemActivitySample {
  readonly idleMs: number;
  readonly displayAsleep: boolean;
}

export interface PresenceSnapshot {
  readonly state: PresenceState;
  readonly source: PresenceSource;
  readonly since: number;
  readonly manualOverride?: PresenceState;
  readonly awayAfterMinutes: number;
  readonly displayAsleep: boolean;
  readonly idleMs: number;
}

export interface PresenceChangedEvent {
  readonly previousState: PresenceState;
  readonly state: PresenceState;
  readonly source: PresenceSource;
  readonly since: number;
  /** Start of the away period that just ended (only on away → present). */
  readonly awaySince?: number;
}

export interface PresenceServiceOptions {
  readonly configService?: LayeredConfigService;
  readonly now?: () => number;
  /** Polls the OS signal every 60s when true (default: on macOS). */
  readonly enableSystemPoll?: boolean;
  readonly systemProbe?: () => Promise<SystemActivitySample | undefined>;
}

const execFileAsync = promisify(execFile);

async function execFileText(cmd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(cmd, [...args], {
    timeout: 3000,
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

/**
 * Reads macOS HID idle time and display power via `ioreg` (no native deps).
 * Apple Silicon exposes display power on `IOMobileFramebuffer`; Intel Macs on
 * `IODisplayWrangler` (4 = on). Returns `undefined` off macOS or on failure so
 * the caller keeps its previous view instead of guessing.
 */
export async function probeMacOsActivity(): Promise<SystemActivitySample | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const [hid, framebuffer] = await Promise.all([
      execFileText("ioreg", ["-c", "IOHIDSystem", "-d", "4", "-r", "-k", "HIDIdleTime"]),
      execFileText("ioreg", ["-r", "-c", "IOMobileFramebuffer", "-d", "1", "-k", "CurrentPowerState"]),
    ]);
    const idleMatch = /"HIDIdleTime"\s*=\s*(\d+)/.exec(hid);
    if (!idleMatch) return undefined;
    const idleMs = Math.floor(Number(idleMatch[1]) / 1_000_000);

    let levels = [...framebuffer.matchAll(/"CurrentPowerState"\s*=\s*(\d+)/g)].map((m) =>
      Number(m[1]),
    );
    let onLevel = 1;
    if (levels.length === 0) {
      const wrangler = await execFileText("ioreg", ["-r", "-n", "IODisplayWrangler", "-d", "1"]).catch(
        () => "",
      );
      levels = [...wrangler.matchAll(/"CurrentPowerState"\s*=\s*(\d+)/g)].map((m) => Number(m[1]));
      onLevel = 4;
    }
    const displayAsleep = levels.length > 0 && levels.every((level) => level < onLevel);
    return { idleMs, displayAsleep };
  } catch {
    return undefined;
  }
}

/**
 * Single source of truth for user presence.
 *
 * Priority: manual > system > default(present). System away = every display
 * off AND no input for `presence.awayAfterMinutes`. A manual override is
 * scoped to the current physical episode: manual `away` ends when the display
 * wakes (user is back), manual `present` ends when the display goes to sleep
 * (user left again), so neither sticks forever.
 */
export class PresenceService {
  private readonly kernel: Kernel;
  private readonly configService?: LayeredConfigService;
  private readonly now: () => number;
  private readonly systemProbe: () => Promise<SystemActivitySample | undefined>;

  private state: PresenceState = "present";
  private source: PresenceSource = "default";
  private since: number;
  private manualOverride?: PresenceState;
  private sample: SystemActivitySample = { idleMs: 0, displayAsleep: false };
  private pollTimer: NodeJS.Timeout | undefined;
  private polling = false;
  private disposed = false;
  private readonly unsubs: Unsubscribe[] = [];

  constructor(kernel: Kernel, options: PresenceServiceOptions = {}) {
    this.kernel = kernel;
    this.configService = options.configService;
    this.now = options.now ?? (() => Date.now());
    this.systemProbe = options.systemProbe ?? probeMacOsActivity;
    this.since = this.now();

    this.unsubs.push(
      kernel.events.on("config.layered.updated", () => {
        this.reconcile();
      }),
    );

    if (options.enableSystemPoll ?? process.platform === "darwin") {
      this.scheduleNextPoll();
      void this.pollSystemSignal();
    }
  }

  private scheduleNextPoll(): void {
    if (this.disposed) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    const intervalMs =
      this.state === "away" && this.sample.displayAsleep
        ? SYSTEM_POLL_AWAY_INTERVAL_MS
        : SYSTEM_POLL_INTERVAL_MS;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = undefined;
      void this.pollSystemSignal().finally(() => {
        this.scheduleNextPoll();
      });
    }, intervalMs);
    this.pollTimer.unref?.();
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  /** Restores a manual override persisted before a Core restart. */
  async hydrate(): Promise<void> {
    const saved = await this.getStore()
      ?.kv.get<PresenceState>(MANUAL_OVERRIDE_KV_KEY)
      .catch(() => undefined);
    if (saved === "away" || saved === "present") {
      this.manualOverride = saved;
      this.reconcile();
    }
  }

  getAwayAfterMinutes(): number {
    const cfg =
      this.configService ?? this.kernel.services.tryGet<LayeredConfigService>("config.layered");
    return cfg?.getEffectiveConfig().presence.awayAfterMinutes ?? DEFAULT_PRESENCE_AWAY_AFTER_MINUTES;
  }

  isAway(): boolean {
    return this.state === "away";
  }

  get(): PresenceSnapshot {
    return {
      state: this.state,
      source: this.source,
      since: this.since,
      ...(this.manualOverride ? { manualOverride: this.manualOverride } : {}),
      awayAfterMinutes: this.getAwayAfterMinutes(),
      displayAsleep: this.sample.displayAsleep,
      idleMs: this.sample.idleMs,
    };
  }

  set(mode: PresenceModeInput): PresenceSnapshot {
    this.setManualOverride(mode === "auto" ? undefined : mode);
    this.reconcile();
    return this.get();
  }

  private setManualOverride(next: PresenceState | undefined): void {
    if (this.manualOverride === next) return;
    this.manualOverride = next;
    const store = this.getStore();
    if (!store) return;
    void (next ? store.kv.set(MANUAL_OVERRIDE_KV_KEY, next) : store.kv.delete(MANUAL_OVERRIDE_KV_KEY)).catch(
      () => {},
    );
  }

  /** Feeds one OS activity sample (poller, desktop shell, or tests). */
  reportSystemSignal(sample: SystemActivitySample): PresenceSnapshot {
    if (this.disposed) return this.get();
    const wasAsleep = this.sample.displayAsleep;
    this.sample = sample;
    if (wasAsleep && !sample.displayAsleep && this.manualOverride === "away") {
      this.setManualOverride(undefined);
    } else if (!wasAsleep && sample.displayAsleep && this.manualOverride === "present") {
      this.setManualOverride(undefined);
    }
    this.reconcile();
    return this.get();
  }

  async pollSystemSignal(): Promise<void> {
    if (this.disposed || this.polling) return;
    this.polling = true;
    try {
      const sample = await this.systemProbe();
      if (sample) this.reportSystemSignal(sample);
    } finally {
      this.polling = false;
    }
  }

  private reconcile(): void {
    if (this.disposed) return;
    let nextState: PresenceState = "present";
    let nextSource: PresenceSource = "default";
    if (this.manualOverride) {
      nextState = this.manualOverride;
      nextSource = "manual";
    } else if (
      this.sample.displayAsleep &&
      this.sample.idleMs >= this.getAwayAfterMinutes() * 60_000
    ) {
      nextState = "away";
      nextSource = "system";
    }

    if (nextState === this.state) {
      this.source = nextSource;
      return;
    }
    const previousState = this.state;
    const previousSince = this.since;
    this.state = nextState;
    this.source = nextSource;
    this.since = this.now();
    this.kernel.events.emit<PresenceChangedEvent>(PRESENCE_CHANGED_TOPIC, {
      previousState,
      state: nextState,
      source: nextSource,
      since: this.since,
      ...(previousState === "away" ? { awaySince: previousSince } : {}),
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = undefined;
    }
    for (const unsub of this.unsubs.splice(0)) unsub();
  }
}
