import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Kernel } from "@mira/kernel";
import type { DeviceRecord, Store } from "@mira/store-api";
import type {
  ApnsEnvironment,
  DevicePairBeginResult,
  DevicePairCompleteResult,
  DevicePlatform,
  DevicePublicView,
  RemoteAccessConfig,
  RemoteAccessStatus,
  RemoteScopeTier,
} from "@mira/ui-api";
import type { LayeredConfigService } from "../config/index.ts";
import { AppError } from "../errors.ts";
import {
  detectPreferredTailscaleIp,
  discoverRemoteNetworkCandidates,
  formatHostForUrl,
  validateAndResolveRemoteBind,
} from "./network-bind.ts";
import { encodeQrMatrix, renderQrTerminal } from "./qr-code.ts";

export const DEVICE_SERVICE_NAME = "devices";

const CORE_FINGERPRINT_KV_KEY = "remote:core_fingerprint";
const PAIRING_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PAIRING_ATTEMPTS = 5;
const LAST_SEEN_PERSIST_INTERVAL_MS = 15_000;

interface PendingPairingCode {
  readonly code: string;
  readonly host: string;
  readonly port: number;
  readonly expiresAt: number;
  failedAttempts: number;
}

export interface RemoteListenerRuntimeState {
  readonly listening: boolean;
  readonly host: string | null;
  readonly port: number | null;
  readonly connectedDeviceIds: readonly string[];
  readonly lastError?: string;
}

export interface RemoteListenerBridge {
  getState(): RemoteListenerRuntimeState;
  applyConfig(config: RemoteAccessConfig): Promise<RemoteListenerRuntimeState>;
  disconnectDevice(deviceId: string): void;
}

export interface DeviceServiceOptions {
  readonly clock?: () => number;
}

export function hashDeviceToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function normalizePlatform(raw: string | undefined): DevicePlatform {
  const lower = raw?.trim().toLowerCase();
  if (lower === "ios" || lower === "macos" || lower === "cli") {
    return lower;
  }
  return "other";
}

function normalizeApnsEnv(raw: string | undefined): ApnsEnvironment | undefined {
  const lower = raw?.trim().toLowerCase();
  if (lower === "production" || lower === "sandbox") {
    return lower;
  }
  return undefined;
}

export class DeviceService {
  private readonly kernel: Kernel;
  private readonly configService: LayeredConfigService;
  private readonly now: () => number;
  private readonly pendingCodes = new Map<string, PendingPairingCode>();
  private readonly memoryDevices = new Map<string, DeviceRecord>();
  private readonly memoryLastSeen = new Map<string, number>();
  private readonly lastPersistedSeen = new Map<string, number>();
  private cachedFingerprint: string | null = null;
  private bridge: RemoteListenerBridge | null = null;

  constructor(
    kernel: Kernel,
    configService: LayeredConfigService,
    options?: DeviceServiceOptions,
  ) {
    this.kernel = kernel;
    this.configService = configService;
    this.now = options?.clock ?? (() => Date.now());
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  setListenerBridge(bridge: RemoteListenerBridge | null): void {
    this.bridge = bridge;
  }

  getRemoteConfig(): RemoteAccessConfig {
    const resolved = this.configService.getEffectiveConfig().remote;
    return {
      enabled: resolved.enabled === true,
      bind: typeof resolved.bind === "string" && resolved.bind.trim() ? resolved.bind.trim() : "auto",
      port:
        typeof resolved.port === "number" &&
        Number.isInteger(resolved.port) &&
        resolved.port >= 1 &&
        resolved.port <= 65535
          ? resolved.port
          : 43192,
      scopes:
        resolved.scopes === "full"
          ? "full"
          : resolved.scopes === "browser-control"
            ? "browser-control"
            : "operate",
    };
  }

  async getFingerprint(): Promise<string> {
    if (this.cachedFingerprint) {
      return this.cachedFingerprint;
    }
    const store = this.getStore();
    if (store) {
      const existing = await store.kv.get<string>(CORE_FINGERPRINT_KV_KEY);
      if (typeof existing === "string" && /^[0-9a-f]{16,64}$/.test(existing)) {
        this.cachedFingerprint = existing;
        return existing;
      }
    }
    const generated = randomBytes(16).toString("hex");
    this.cachedFingerprint = generated;
    if (store) {
      await store.kv.set(CORE_FINGERPRINT_KV_KEY, generated);
    }
    return generated;
  }

  async getRemoteStatus(): Promise<RemoteAccessStatus> {
    const cfg = this.getRemoteConfig();
    const fingerprint = await this.getFingerprint();
    const candidates = discoverRemoteNetworkCandidates();
    const tailscaleIp = detectPreferredTailscaleIp();
    let resolvedBind: string | null = null;
    let bindError: string | undefined;
    try {
      resolvedBind = validateAndResolveRemoteBind(cfg.bind);
    } catch (err) {
      bindError = err instanceof Error ? err.message : String(err);
    }

    const runtime = this.bridge?.getState() ?? {
      listening: false,
      host: null,
      port: null,
      connectedDeviceIds: [],
    };
    const wsUrl =
      runtime.listening && runtime.host && runtime.port
        ? `ws://${formatHostForUrl(runtime.host)}:${runtime.port}/ws`
        : resolvedBind
          ? `ws://${formatHostForUrl(resolvedBind)}:${cfg.port}/ws`
          : null;

    const lastError = runtime.lastError ?? bindError;
    return {
      enabled: cfg.enabled,
      listening: runtime.listening,
      configuredBind: cfg.bind,
      resolvedBind,
      listeningHost: runtime.host,
      listeningPort: runtime.port,
      port: cfg.port,
      scopes: cfg.scopes,
      fingerprint,
      wsUrl,
      tailscaleIp,
      candidates,
      connectedDevices: runtime.connectedDeviceIds.length,
      ...(lastError ? { lastError } : {}),
    };
  }

  async updateRemoteConfig(patch: {
    readonly enabled?: boolean;
    readonly bind?: string;
    readonly port?: number;
    readonly scopes?: RemoteScopeTier;
  }): Promise<RemoteAccessStatus> {
    // Validate all fields before persisting any so a failing patch never writes partial config.
    let normalizedBind: string | undefined;
    if (patch.bind !== undefined) {
      normalizedBind = patch.bind.trim() || "auto";
      if (normalizedBind.toLowerCase() !== "auto") {
        // Validate immediately so invalid / 0.0.0.0 binds fail before persisting.
        validateAndResolveRemoteBind(normalizedBind);
      }
    }
    if (patch.port !== undefined) {
      if (
        !Number.isInteger(patch.port) ||
        patch.port < 1 ||
        patch.port > 65535
      ) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Invalid remote port "${String(patch.port)}": expected integer 1..65535`,
        );
      }
    }
    if (patch.scopes !== undefined) {
      if (
        patch.scopes !== "operate" &&
        patch.scopes !== "browser-control" &&
        patch.scopes !== "full"
      ) {
        throw new AppError(
          "INVALID_CONFIG_VALUE",
          -32602,
          `Invalid remote scopes "${String(patch.scopes)}": expected "operate" | "browser-control" | "full"`,
        );
      }
    }

    if (normalizedBind !== undefined) {
      this.configService.set("remote.bind", normalizedBind, { scope: "global" });
    }
    if (patch.port !== undefined) {
      this.configService.set("remote.port", patch.port, { scope: "global" });
    }
    if (patch.scopes !== undefined) {
      this.configService.set("remote.scopes", patch.scopes, { scope: "global" });
    }
    if (patch.enabled !== undefined) {
      this.configService.set("remote.enabled", patch.enabled, { scope: "global" });
    }

    const updatedConfig = this.getRemoteConfig();
    if (this.bridge) {
      await this.bridge.applyConfig(updatedConfig);
    }
    const status = await this.getRemoteStatus();
    this.kernel.events.emit("remote.changed", status);
    return status;
  }

  private pruneExpiredCodes(): void {
    const now = this.now();
    for (const [code, entry] of this.pendingCodes) {
      if (entry.expiresAt <= now || entry.failedAttempts >= MAX_PAIRING_ATTEMPTS) {
        this.pendingCodes.delete(code);
      }
    }
  }

  peekValidPairingCode(code: string | null | undefined): boolean {
    if (!code) return false;
    this.pruneExpiredCodes();
    const entry = this.pendingCodes.get(code.trim());
    return entry !== undefined;
  }

  recordFailedPairingProbe(code: string | null | undefined): void {
    this.pruneExpiredCodes();
    const trimmed = code?.trim();
    if (trimmed) {
      const exact = this.pendingCodes.get(trimmed);
      if (exact) {
        exact.failedAttempts += 1;
        if (exact.failedAttempts >= MAX_PAIRING_ATTEMPTS) {
          this.pendingCodes.delete(trimmed);
        }
        return;
      }
    }
    // Failed probe with an unknown/wrong code counts against all active pairing windows
    // so brute-force guesses lock out active codes after MAX_PAIRING_ATTEMPTS failures.
    for (const [pendingCode, entry] of this.pendingCodes) {
      entry.failedAttempts += 1;
      if (entry.failedAttempts >= MAX_PAIRING_ATTEMPTS) {
        this.pendingCodes.delete(pendingCode);
      }
    }
  }

  async beginPairing(options?: {
    readonly host?: string;
    readonly port?: number;
  }): Promise<DevicePairBeginResult> {
    this.pruneExpiredCodes();
    const cfg = this.getRemoteConfig();
    const runtime = this.bridge?.getState();
    const explicitHost = options?.host?.trim();
    if (explicitHost) {
      validateAndResolveRemoteBind(explicitHost);
    }
    const host =
      explicitHost ??
      (runtime?.listening && runtime.host ? runtime.host : null) ??
      validateAndResolveRemoteBind(cfg.bind) ??
      "127.0.0.1";
    const port =
      options?.port ??
      (runtime?.listening && runtime.port ? runtime.port : cfg.port);

    const fingerprint = await this.getFingerprint();
    const code = randomBytes(18).toString("base64url");
    const expiresAt = this.now() + PAIRING_TTL_MS;
    this.pendingCodes.set(code, {
      code,
      host,
      port,
      expiresAt,
      failedAttempts: 0,
    });

    const pairUri = `mira-pair://${formatHostForUrl(host)}:${port}?code=${encodeURIComponent(code)}&fp=${fingerprint}`;
    const qrMatrix = encodeQrMatrix(pairUri);
    const qrTerminal = renderQrTerminal(qrMatrix);

    return {
      code,
      pairUri,
      host,
      port,
      fingerprint,
      expiresAt,
      qrMatrix,
      qrTerminal,
    };
  }

  async completePairing(input: {
    readonly code: string;
    readonly name: string;
    readonly platform?: string;
    readonly pushToken?: string;
    readonly apnsEnv?: string;
  }): Promise<DevicePairCompleteResult> {
    this.pruneExpiredCodes();
    const trimmedCode = input.code.trim();
    const pending = this.pendingCodes.get(trimmedCode);
    if (!pending || pending.expiresAt <= this.now()) {
      this.pendingCodes.delete(trimmedCode);
      this.recordFailedPairingProbe(trimmedCode);
      throw new AppError(
        "PAIRING_CODE_INVALID",
        -32041,
        "Pairing code is invalid, expired, or already used.",
      );
    }
    const trimmedName = input.name.trim();
    if (!trimmedName) {
      throw new AppError(
        "INVALID_SETTING",
        -32602,
        "Device name must not be empty.",
      );
    }

    // Consume single-use code atomically before persisting.
    this.pendingCodes.delete(trimmedCode);

    const token = `mira_dev_${randomBytes(32).toString("base64url")}`;
    const tokenHash = hashDeviceToken(token);
    const now = this.now();
    const cfg = this.getRemoteConfig();
    const platform = normalizePlatform(input.platform);
    const apnsEnv = normalizeApnsEnv(input.apnsEnv);
    const pushToken = input.pushToken?.trim() || undefined;

    const record: DeviceRecord = {
      id: `dev_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      name: trimmedName,
      platform,
      tokenHash,
      scopes: cfg.scopes,
      ...(pushToken ? { pushToken } : {}),
      ...(apnsEnv ? { apnsEnv } : {}),
      createdAt: now,
      lastSeenAt: now,
    };

    await this.saveRecord(record);
    const fingerprint = await this.getFingerprint();
    const status = await this.getRemoteStatus();
    const view = this.toPublicView(record, new Set(this.bridge?.getState().connectedDeviceIds ?? []));
    await this.emitDevicesChanged();

    return {
      device: view,
      token,
      fingerprint,
      wsUrl: status.wsUrl,
    };
  }

  async authenticateToken(rawToken: string | null | undefined): Promise<DeviceRecord | undefined> {
    if (!rawToken || !rawToken.trim()) {
      return undefined;
    }
    const tokenHash = hashDeviceToken(rawToken.trim());
    const store = this.getStore();
    const record = store?.devices
      ? await store.devices.getByTokenHash(tokenHash)
      : [...this.memoryDevices.values()].find((d) => d.tokenHash === tokenHash);
    if (!record || record.revokedAt !== undefined) {
      return undefined;
    }
    await this.touchDeviceSeen(record.id);
    return {
      ...record,
      lastSeenAt: this.memoryLastSeen.get(record.id) ?? record.lastSeenAt,
    };
  }

  async touchDeviceSeen(deviceId: string): Promise<void> {
    const now = this.now();
    this.memoryLastSeen.set(deviceId, now);
    const mem = this.memoryDevices.get(deviceId);
    if (mem) {
      this.memoryDevices.set(deviceId, { ...mem, lastSeenAt: now });
    }
    const lastPersisted = this.lastPersistedSeen.get(deviceId) ?? 0;
    if (now - lastPersisted >= LAST_SEEN_PERSIST_INTERVAL_MS) {
      this.lastPersistedSeen.set(deviceId, now);
      const store = this.getStore();
      if (store?.devices) {
        await store.devices.touchLastSeen(deviceId, now);
      }
    }
  }

  async listDevices(options?: {
    readonly includeRevoked?: boolean;
    readonly withPushTokenOnly?: boolean;
  }): Promise<readonly DevicePublicView[]> {
    const records = await this.listRawDevices(options);
    const onlineSet = new Set(this.bridge?.getState().connectedDeviceIds ?? []);
    return records.map((r) => this.toPublicView(r, onlineSet));
  }

  /** Raw record list including `pushToken` for internal L4/APNs notification delivery (never sent over UI RPC). */
  async listRawDevices(options?: {
    readonly includeRevoked?: boolean;
    readonly withPushTokenOnly?: boolean;
  }): Promise<readonly DeviceRecord[]> {
    const store = this.getStore();
    const list = store?.devices
      ? await store.devices.list(options)
      : [...this.memoryDevices.values()]
          .filter((d) => (options?.includeRevoked ? true : d.revokedAt === undefined))
          .filter((d) => (options?.withPushTokenOnly ? Boolean(d.pushToken) : true))
          .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    return list.map((r) => {
      const memSeen = this.memoryLastSeen.get(r.id);
      return memSeen && memSeen > r.lastSeenAt ? { ...r, lastSeenAt: memSeen } : r;
    });
  }

  async revokeDevice(id: string): Promise<DevicePublicView> {
    const existing = await this.getRawDevice(id);
    if (!existing) {
      throw new AppError(
        "DEVICE_NOT_FOUND",
        -32042,
        `Device "${id}" not found.`,
      );
    }
    const now = this.now();
    const updated: DeviceRecord = {
      ...existing,
      revokedAt: existing.revokedAt ?? now,
    };
    const store = this.getStore();
    if (store?.devices) {
      await store.devices.revoke(id, updated.revokedAt!);
    }
    this.memoryDevices.set(id, updated);
    this.bridge?.disconnectDevice(id);
    await this.emitDevicesChanged();
    return this.toPublicView(updated, new Set());
  }

  async renameDevice(id: string, name: string): Promise<DevicePublicView> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new AppError(
        "INVALID_SETTING",
        -32602,
        "Device name must not be empty.",
      );
    }
    const existing = await this.getRawDevice(id);
    if (!existing) {
      throw new AppError(
        "DEVICE_NOT_FOUND",
        -32042,
        `Device "${id}" not found.`,
      );
    }
    const updated: DeviceRecord = {
      ...existing,
      name: trimmed,
    };
    await this.saveRecord(updated);
    await this.emitDevicesChanged();
    const onlineSet = new Set(this.bridge?.getState().connectedDeviceIds ?? []);
    return this.toPublicView(updated, onlineSet);
  }

  async registerPushToken(
    deviceId: string,
    input: { readonly pushToken: string | null; readonly apnsEnv?: string },
  ): Promise<DevicePublicView> {
    const existing = await this.getRawDevice(deviceId);
    if (!existing || existing.revokedAt !== undefined) {
      throw new AppError(
        "DEVICE_NOT_FOUND",
        -32042,
        `Active device "${deviceId}" not found.`,
      );
    }
    const pushToken = input.pushToken?.trim() || undefined;
    const apnsEnv = normalizeApnsEnv(input.apnsEnv) ?? existing.apnsEnv;
    const { pushToken: _prevPush, apnsEnv: _prevEnv, ...rest } = existing;
    const updated: DeviceRecord = {
      ...rest,
      ...(pushToken ? { pushToken } : {}),
      ...(apnsEnv ? { apnsEnv } : {}),
      lastSeenAt: this.now(),
    };
    await this.saveRecord(updated);
    await this.emitDevicesChanged();
    const onlineSet = new Set(this.bridge?.getState().connectedDeviceIds ?? []);
    return this.toPublicView(updated, onlineSet);
  }

  notifyConnectionsChanged(): void {
    void this.getRemoteStatus().then((status) => {
      this.kernel.events.emit("remote.changed", status);
    });
    void this.emitDevicesChanged();
  }

  private async getRawDevice(id: string): Promise<DeviceRecord | undefined> {
    const store = this.getStore();
    if (store?.devices) {
      return store.devices.get(id);
    }
    return this.memoryDevices.get(id);
  }

  private async saveRecord(record: DeviceRecord): Promise<void> {
    this.memoryDevices.set(record.id, record);
    const store = this.getStore();
    if (store?.devices) {
      await store.devices.upsert(record);
    }
  }

  private toPublicView(
    record: DeviceRecord,
    onlineIds: ReadonlySet<string>,
  ): DevicePublicView {
    const memSeen = this.memoryLastSeen.get(record.id);
    const lastSeenAt =
      memSeen && memSeen > record.lastSeenAt ? memSeen : record.lastSeenAt;
    return {
      id: record.id,
      name: record.name,
      platform: record.platform,
      scopes: record.scopes,
      hasPushToken: Boolean(record.pushToken),
      ...(record.apnsEnv ? { apnsEnv: record.apnsEnv } : {}),
      createdAt: record.createdAt,
      lastSeenAt,
      ...(record.revokedAt !== undefined ? { revokedAt: record.revokedAt } : {}),
      online: record.revokedAt === undefined && onlineIds.has(record.id),
    };
  }

  private async emitDevicesChanged(): Promise<void> {
    const devices = await this.listDevices({ includeRevoked: true });
    this.kernel.events.emit("device.changed", { devices });
  }
}
