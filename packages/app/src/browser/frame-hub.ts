import type {
  BrowserFrameHeader,
  BrowserInputEvent,
  CallerContext,
  RemoteScopeTier,
} from "@mira/ui-api";
import type { CdpConnection } from "./cdp-pipe.ts";

export interface StreamSocketLike {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface RemoteTakeoverAuditEntry {
  readonly deviceId?: string;
  readonly deviceName?: string;
  readonly tabId: string;
  readonly profileName: string;
  readonly startedAt: number;
  endedAt?: number;
  inputCount: number;
}

interface FramePacket {
  readonly seq: number;
  readonly wirePacket: Uint8Array;
}

interface ViewerSubscriber {
  readonly socket: StreamSocketLike;
  readonly tabId: string;
  readonly caller: CallerContext;
  readonly isRemote: boolean;
  readonly minIntervalMs: number;
  inFlight: boolean;
  lastSentAt: number;
  latestSlot: FramePacket | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  sentFrames: number;
  droppedFrames: number;
  lastCursor?: string;
  /** The viewer shows the real page itself: it counts as watching but takes no frames. */
  frameless?: boolean;
}

interface TabScreencastChannel {
  readonly tabId: string;
  targetId?: string;
  readonly profileId?: string;
  readonly getProfileName: () => string;
  readonly getViewport?: () => {
    readonly width: number;
    readonly height: number;
    readonly deviceScaleFactor?: number;
  };
  connection: CdpConnection;
  /** Real background window: activating it would steal the user's focus. */
  headed: boolean;
  cdpSessionId: string;
  readonly viewers: Set<ViewerSubscriber>;
  /** Key of the running `Page.startScreencast` parameters (`null` = stopped). */
  activeSpec: string | null;
  seq: number;
  lastPacket: FramePacket | null;
  lastFrameAt: number;
  captureInFlight: boolean;
  nudgeTimer: ReturnType<typeof setTimeout> | null;
  unsubscribeCdp?: () => void;
  reconcilePromise?: Promise<void> | null;
  reconcileDirty?: boolean;
}

const WS_OPEN = 1;
const LOCAL_MAX_FPS = 60;
const REMOTE_MAX_FPS = 5;
const LOCAL_QUALITY = 85;
const REMOTE_QUALITY = 65;

interface ScreencastParams {
  readonly format: "jpeg";
  readonly quality: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly everyNthFrame: number;
}

/**
 * Screencast parameters for the current viewers: local viewers get
 * frames at the viewport's physical resolution (CSS size × DPR, bounded), while
 * remote-only viewers keep the bandwidth-friendly 800×600 cap.
 */
export function computeScreencastParams(
  hasLocalViewer: boolean,
  viewport?: { readonly width: number; readonly height: number; readonly deviceScaleFactor?: number },
): ScreencastParams {
  if (!hasLocalViewer) {
    return { format: "jpeg", quality: REMOTE_QUALITY, maxWidth: 800, maxHeight: 600, everyNthFrame: 1 };
  }
  const dpr = viewport?.deviceScaleFactor && viewport.deviceScaleFactor > 0 ? viewport.deviceScaleFactor : 1;
  const w = (viewport?.width ?? 1280) * dpr;
  const h = (viewport?.height ?? 800) * dpr;
  return {
    format: "jpeg",
    quality: LOCAL_QUALITY,
    maxWidth: Math.max(1280, Math.min(2560, Math.round(w))),
    maxHeight: Math.max(960, Math.min(1920, Math.round(h))),
    everyNthFrame: 1,
  };
}

export function encodeBrowserFramePacket(
  header: BrowserFrameHeader,
  jpegBytes: Uint8Array,
): Uint8Array {
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + headerBytes.byteLength + jpegBytes.byteLength);
  new DataView(out.buffer).setUint32(0, headerBytes.byteLength, false);
  out.set(headerBytes, 4);
  out.set(jpegBytes, 4 + headerBytes.byteLength);
  return out;
}

export function decodeBrowserFramePacket(raw: Uint8Array): {
  readonly header: BrowserFrameHeader;
  readonly jpegBytes: Uint8Array;
} {
  if (raw.byteLength < 4) {
    throw new Error("Invalid browser stream frame packet (< 4 bytes)");
  }
  const hdrLen = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
  if (4 + hdrLen > raw.byteLength) {
    throw new Error("Corrupt browser stream frame header length");
  }
  const headerJson = new TextDecoder().decode(raw.subarray(4, 4 + hdrLen));
  const header = JSON.parse(headerJson) as BrowserFrameHeader;
  const jpegBytes = raw.subarray(4 + hdrLen);
  return { header, jpegBytes };
}

export interface FrameHubOptions {
  readonly getConfiguredRemoteScope?: () => RemoteScopeTier;
  readonly onInputFromStream?: (
    tabId: string,
    event: BrowserInputEvent,
    caller: CallerContext,
  ) => Promise<unknown>;
  readonly onViewerCountChanged?: (tabId: string, profileId?: string, count?: number) => void;
  /** A local viewer showing the real page reports that the user is using it. */
  readonly onHumanActivity?: (tabId: string) => void;
}

/**
 * Reference-counted binary screencast fan-out hub with immediate Chrome ACK,
 * application-level `inFlight = 1` flow control, and per-viewer `latest-wins`
 * single-slot dropping.
 */
export class FrameHub {
  private readonly channels = new Map<string, TabScreencastChannel>();
  private readonly viewersBySocket = new Map<StreamSocketLike, ViewerSubscriber>();
  private readonly remoteAudits: RemoteTakeoverAuditEntry[] = [];
  private readonly activeAuditBySocket = new Map<StreamSocketLike, RemoteTakeoverAuditEntry>();

  constructor(private readonly options: FrameHubOptions = {}) {}

  registerTab(input: {
    readonly tabId: string;
    readonly targetId?: string;
    readonly profileId?: string;
    readonly getProfileName: () => string;
    readonly getViewport?: () => {
      readonly width: number;
      readonly height: number;
      readonly deviceScaleFactor?: number;
    };
    readonly connection: CdpConnection;
    readonly headed?: boolean;
    readonly cdpSessionId: string;
  }): void {
    const existing = this.channels.get(input.tabId);
    if (existing) {
      existing.cdpSessionId = input.cdpSessionId;
      return;
    }

    const channel: TabScreencastChannel = {
      tabId: input.tabId,
      ...(input.targetId ? { targetId: input.targetId } : {}),
      ...(input.profileId ? { profileId: input.profileId } : {}),
      getProfileName: input.getProfileName,
      ...(input.getViewport ? { getViewport: input.getViewport } : {}),
      connection: input.connection,
      headed: input.headed === true,
      cdpSessionId: input.cdpSessionId,
      viewers: new Set(),
      activeSpec: null,
      seq: 0,
      lastPacket: null,
      lastFrameAt: 0,
      captureInFlight: false,
      nudgeTimer: null,
    };

    this.subscribeFrames(channel);
    this.channels.set(input.tabId, channel);
  }

  /** Continues a tab's stream from the page that replaced it in another browser process. */
  async moveTab(
    tabId: string,
    page: {
      readonly targetId: string;
      readonly connection: CdpConnection;
      readonly headed: boolean;
      readonly cdpSessionId: string;
    },
  ): Promise<void> {
    const channel = this.channels.get(tabId);
    if (!channel) return;
    channel.unsubscribeCdp?.();
    Object.assign(channel, page);
    channel.activeSpec = null;
    this.subscribeFrames(channel);
    await this.reconcileScreencast(channel);
  }

  private subscribeFrames(channel: TabScreencastChannel): void {
    channel.unsubscribeCdp = channel.connection.onEvent((ev) => {
      if (ev.sessionId !== channel.cdpSessionId) return;
      if (ev.method !== "Page.screencastFrame" || !ev.params) return;

      // Immediately ACK Chrome so producer never stalls on slow remote viewers!
      const frameSessionId = ev.params.sessionId;
      void channel.connection
        .send(
          "Page.screencastFrameAck",
          { sessionId: frameSessionId },
          { sessionId: channel.cdpSessionId, timeoutMs: 3_000 },
        )
        .catch(() => {});

      const b64 = typeof ev.params.data === "string" ? ev.params.data : "";
      if (b64) {
        const jpegBytes = Buffer.from(b64, "base64");
        const meta = (ev.params.metadata ?? {}) as Record<string, unknown>;
        this.broadcastJpeg(channel, jpegBytes, meta);
      }

      if (channel.viewers.size === 0) {
        void this.reconcileScreencast(channel);
      }
    });
  }

  private broadcastJpeg(
    channel: TabScreencastChannel,
    jpegBytes: Uint8Array,
    meta: Record<string, unknown> = {},
  ): void {
    const vp = channel.getViewport?.();
    const seq = ++channel.seq;
    const header: BrowserFrameHeader = {
      tabId: channel.tabId,
      seq,
      deviceWidth:
        typeof meta.deviceWidth === "number" ? meta.deviceWidth : (vp?.width ?? 1280),
      deviceHeight:
        typeof meta.deviceHeight === "number" ? meta.deviceHeight : (vp?.height ?? 800),
      pageScaleFactor:
        typeof meta.pageScaleFactor === "number" ? meta.pageScaleFactor : 1,
      offsetTop: typeof meta.offsetTop === "number" ? meta.offsetTop : 0,
      scrollOffsetX: typeof meta.scrollOffsetX === "number" ? meta.scrollOffsetX : 0,
      scrollOffsetY: typeof meta.scrollOffsetY === "number" ? meta.scrollOffsetY : 0,
    };
    const wirePacket = encodeBrowserFramePacket(header, jpegBytes);
    const pkt: FramePacket = { seq, wirePacket };
    channel.lastPacket = pkt;
    channel.lastFrameAt = Date.now();

    for (const viewer of channel.viewers) {
      if (viewer.frameless) continue;
      if (viewer.latestSlot !== null) {
        viewer.droppedFrames++;
      }
      viewer.latestSlot = pkt;
      this.tryFlushViewer(viewer);
    }
  }

  private activateChannelTarget(ch: TabScreencastChannel): void {
    if (ch.headed || !ch.connection.isConnected()) return;
    if (ch.targetId) {
      void ch.connection
        .send("Target.activateTarget", { targetId: ch.targetId }, { timeoutMs: 2_000 })
        .catch(() => {});
    }
    void ch.connection
      .send("Page.bringToFront", {}, { sessionId: ch.cdpSessionId, timeoutMs: 2_000 })
      .catch(() => {});
  }

  private async captureBootstrapOrNudgeFrame(ch: TabScreencastChannel): Promise<void> {
    if (ch.captureInFlight || !this.wantsFrames(ch) || !ch.connection.isConnected()) {
      return;
    }
    ch.captureInFlight = true;
    const startedAt = Date.now();
    try {
      const quality = this.hasLocalViewer(ch) ? LOCAL_QUALITY : REMOTE_QUALITY;
      // A screenshot carries no metadata, and the page may not have the size Core asked for.
      const [res, size] = await Promise.all([
        ch.connection.send<{ data?: string }>(
          "Page.captureScreenshot",
          { format: "jpeg", quality },
          { sessionId: ch.cdpSessionId, timeoutMs: 2_500 },
        ),
        this.readPageSize(ch),
      ]);
      // Skip if a newer native screencastFrame already arrived while screenshot was capturing
      if (ch.lastFrameAt >= startedAt) {
        return;
      }
      if (typeof res?.data === "string" && res.data.length > 0 && ch.viewers.size > 0) {
        this.broadcastJpeg(ch, Buffer.from(res.data, "base64"), size);
      }
    } catch {
      // ignore transient navigation / closed session errors
    } finally {
      ch.captureInFlight = false;
    }
  }

  /** Real CSS size of the page; empty when it cannot be read, which leaves Core's viewport. */
  private async readPageSize(ch: TabScreencastChannel): Promise<Record<string, unknown>> {
    try {
      const res = await ch.connection.send<{ result?: { value?: unknown } }>(
        "Runtime.evaluate",
        { expression: "[innerWidth, innerHeight]", returnByValue: true },
        { sessionId: ch.cdpSessionId, timeoutMs: 2_500 },
      );
      const value = res?.result?.value;
      if (!Array.isArray(value)) return {};
      const [width, height] = value as readonly unknown[];
      return typeof width === "number" && width > 0 && typeof height === "number" && height > 0
        ? { deviceWidth: width, deviceHeight: height }
        : {};
    } catch {
      return {};
    }
  }

  /**
   * Ensures active viewers receive a fresh frame promptly after an action or navigation
   * even if headless Chromium's compositor coalesces or skips `Page.screencastFrame`
   * (e.g. `<select>` option changes, static page pop-out, or multi-tab activation).
   */
  nudgeTabFrame(tabId: string, delayMs = 65): void {
    const ch = this.channels.get(tabId);
    if (!ch || ch.viewers.size === 0 || !ch.connection.isConnected()) return;
    this.activateChannelTarget(ch);
    if (ch.nudgeTimer) {
      clearTimeout(ch.nudgeTimer);
    }
    const scheduledAt = Date.now();
    const timer = setTimeout(() => {
      ch.nudgeTimer = null;
      if (ch.viewers.size === 0) return;
      if (ch.lastFrameAt < scheduledAt) {
        void this.captureBootstrapOrNudgeFrame(ch);
      }
    }, delayMs);
    timer.unref?.();
    ch.nudgeTimer = timer;
  }

  updateTabSession(tabId: string, newCdpSessionId: string): void {
    const ch = this.channels.get(tabId);
    if (!ch) return;
    ch.cdpSessionId = newCdpSessionId;
    ch.activeSpec = null;
    void this.reconcileScreencast(ch);
  }

  async unregisterTab(tabId: string): Promise<void> {
    const ch = this.channels.get(tabId);
    if (!ch) return;
    this.channels.delete(tabId);
    if (ch.nudgeTimer) {
      clearTimeout(ch.nudgeTimer);
      ch.nudgeTimer = null;
    }
    ch.unsubscribeCdp?.();
    for (const v of [...ch.viewers]) {
      this.detachSocket(v.socket, 1000, "Tab closed");
    }
    if (ch.activeSpec !== null && ch.connection.isConnected()) {
      await ch.connection
        .send("Page.stopScreencast", {}, { sessionId: ch.cdpSessionId, timeoutMs: 2_000 })
        .catch(() => {});
      ch.activeSpec = null;
    }
  }

  isScreencastActive(tabId: string): boolean {
    return this.channels.get(tabId)?.activeSpec !== null && this.channels.has(tabId);
  }

  getViewerCount(tabId: string): number {
    return this.channels.get(tabId)?.viewers.size ?? 0;
  }

  getViewerCountForProfile(profileId: string): number {
    let total = 0;
    for (const ch of this.channels.values()) {
      if (ch.profileId === profileId) total += ch.viewers.size;
    }
    return total;
  }

  listRemoteAudits(): readonly RemoteTakeoverAuditEntry[] {
    return [...this.remoteAudits];
  }

  async attachViewer(
    socket: StreamSocketLike,
    tabId: string,
    caller: CallerContext,
  ): Promise<void> {
    // Detach previous tab subscription on same socket if re-subscribing
    if (this.viewersBySocket.has(socket)) {
      this.detachSocket(socket);
    }

    const ch = this.channels.get(tabId);
    if (!ch) {
      socket.send(
        JSON.stringify({ type: "error", code: "TAB_NOT_FOUND", message: `Tab "${tabId}" not found.` }),
      );
      return;
    }

    const isRemote = caller.kind !== "local";
    const viewer: ViewerSubscriber = {
      socket,
      tabId,
      caller,
      isRemote,
      minIntervalMs: 1000 / (isRemote ? REMOTE_MAX_FPS : LOCAL_MAX_FPS),
      inFlight: false,
      lastSentAt: 0,
      latestSlot: null,
      flushTimer: null,
      sentFrames: 0,
      droppedFrames: 0,
    };

    ch.viewers.add(viewer);
    this.viewersBySocket.set(socket, viewer);
    socket.send(
      JSON.stringify({
        type: "ready",
        tabId,
        tier: isRemote ? "remote" : "local",
        maxFps: isRemote ? REMOTE_MAX_FPS : LOCAL_MAX_FPS,
      }),
    );

    // Deliver cached last frame immediately (0ms pop-out transition)
    if (ch.lastPacket) {
      viewer.latestSlot = ch.lastPacket;
      this.tryFlushViewer(viewer);
    }

    this.activateChannelTarget(ch);
    await this.reconcileScreencast(ch);
    if (!ch.lastPacket || Date.now() - ch.lastFrameAt > 250) {
      void this.captureBootstrapOrNudgeFrame(ch);
    }
    this.options.onViewerCountChanged?.(tabId, ch.profileId, ch.viewers.size);
  }

  handleSocketMessage(socket: StreamSocketLike, raw: string | Uint8Array): void {
    const viewer = this.viewersBySocket.get(socket);
    if (!viewer) return;

    const text =
      typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    if (text === "ack") {
      viewer.inFlight = false;
      this.tryFlushViewer(viewer);
      return;
    }

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === "ack") {
      viewer.inFlight = false;
      this.tryFlushViewer(viewer);
      return;
    }

    // Loopback only: a remote device has no native view and must keep its stream.
    if (!viewer.isRemote && msg.type === "frames" && typeof msg.enabled === "boolean") {
      viewer.frameless = !msg.enabled;
      viewer.latestSlot = null;
      const ch = this.channels.get(viewer.tabId);
      if (ch) void this.reconcileScreencast(ch);
      return;
    }
    if (!viewer.isRemote && msg.type === "human-activity") {
      this.options.onHumanActivity?.(viewer.tabId);
      return;
    }

    if (msg.type === "input" && msg.event && typeof msg.event === "object") {
      if (viewer.isRemote && !this.isRemoteBrowserControlAllowed(viewer.caller)) {
        socket.send(
          JSON.stringify({
            type: "error",
            code: "REMOTE_SCOPE_DENIED",
            message: "Remote browser input requires `browser-control` or `full` scope.",
          }),
        );
        return;
      }

      if (viewer.isRemote) {
        let audit = this.activeAuditBySocket.get(socket);
        const ch = this.channels.get(viewer.tabId);
        if (!audit) {
          audit = {
            deviceId: viewer.caller.deviceId,
            deviceName: viewer.caller.deviceName,
            tabId: viewer.tabId,
            profileName: ch?.getProfileName() ?? "ephemeral",
            startedAt: Date.now(),
            inputCount: 0,
          };
          this.activeAuditBySocket.set(socket, audit);
          this.remoteAudits.push(audit);
          if (this.remoteAudits.length > 200) {
            this.remoteAudits.splice(0, this.remoteAudits.length - 200);
          }
        }
        audit.inputCount++;
      }

      void this.options
        .onInputFromStream?.(
          viewer.tabId,
          msg.event as BrowserInputEvent,
          viewer.caller,
        )
        .then((res) => {
          if (!res || typeof res !== "object" || socket.readyState !== WS_OPEN) return;
          const r = res as { copiedText?: unknown; cursor?: unknown };
          if (typeof r.copiedText === "string") {
            socket.send(JSON.stringify({ type: "clipboard", text: r.copiedText }));
          }
          if (typeof r.cursor === "string" && r.cursor !== viewer.lastCursor) {
            viewer.lastCursor = r.cursor;
            socket.send(JSON.stringify({ type: "cursor", cursor: r.cursor }));
          }
        })
        .catch((err: unknown) => {
          if (socket.readyState === WS_OPEN) {
            socket.send(
              JSON.stringify({
                type: "error",
                code: "INPUT_FAILED",
                message: err instanceof Error ? err.message : String(err),
              }),
            );
          }
        });
    }
  }

  private isRemoteBrowserControlAllowed(caller: CallerContext): boolean {
    if (caller.kind === "local") return true;
    const configured = this.options.getConfiguredRemoteScope?.() ?? "operate";
    const eff =
      caller.kind === "remote-chat" && caller.scopes === "operate"
        ? "operate"
        : configured;
    return eff === "browser-control" || eff === "full";
  }

  detachSocket(socket: StreamSocketLike, closeCode?: number, closeReason?: string): void {
    const audit = this.activeAuditBySocket.get(socket);
    if (audit) {
      audit.endedAt = Date.now();
      this.activeAuditBySocket.delete(socket);
    }

    const viewer = this.viewersBySocket.get(socket);
    if (!viewer) return;
    this.viewersBySocket.delete(socket);
    if (viewer.flushTimer) {
      clearTimeout(viewer.flushTimer);
      viewer.flushTimer = null;
    }

    const ch = this.channels.get(viewer.tabId);
    if (ch) {
      ch.viewers.delete(viewer);
      void this.reconcileScreencast(ch);
      this.options.onViewerCountChanged?.(viewer.tabId, ch.profileId, ch.viewers.size);
    }

    if (closeCode !== undefined) {
      try {
        socket.close(closeCode, closeReason);
      } catch {
        // ignore
      }
    }
  }

  private tryFlushViewer(viewer: ViewerSubscriber): void {
    if (viewer.flushTimer) {
      clearTimeout(viewer.flushTimer);
      viewer.flushTimer = null;
    }
    if (viewer.inFlight || !viewer.latestSlot) return;
    if (viewer.socket.readyState !== WS_OPEN) {
      this.detachSocket(viewer.socket);
      return;
    }

    const now = performance.now();
    const elapsed = now - viewer.lastSentAt;
    if (viewer.lastSentAt > 0 && elapsed < viewer.minIntervalMs) {
      const waitMs = Math.max(4, Math.ceil(viewer.minIntervalMs - elapsed));
      const t = setTimeout(() => this.tryFlushViewer(viewer), waitMs);
      t.unref?.();
      viewer.flushTimer = t;
      return;
    }

    const pkt = viewer.latestSlot;
    viewer.latestSlot = null;
    viewer.inFlight = true;
    viewer.lastSentAt = now;
    viewer.sentFrames++;
    try {
      viewer.socket.send(pkt.wirePacket);
    } catch {
      this.detachSocket(viewer.socket);
    }
  }

  /** Re-applies screencast parameters after the tab viewport changed (HiDPI). */
  async reconcileTabScreencast(tabId: string): Promise<void> {
    const ch = this.channels.get(tabId);
    if (ch) await this.reconcileScreencast(ch);
  }

  private hasLocalViewer(ch: TabScreencastChannel): boolean {
    for (const v of ch.viewers) {
      if (!v.isRemote && !v.frameless) return true;
    }
    return false;
  }

  private wantsFrames(ch: TabScreencastChannel): boolean {
    for (const v of ch.viewers) {
      if (!v.frameless) return true;
    }
    return false;
  }

  private reconcileScreencast(ch: TabScreencastChannel): Promise<void> {
    ch.reconcileDirty = true;
    if (ch.reconcilePromise) {
      return ch.reconcilePromise;
    }
    const run = (async () => {
      while (ch.reconcileDirty) {
        ch.reconcileDirty = false;
        await this.runReconcileScreencast(ch);
      }
    })().finally(() => {
      if (ch.reconcilePromise === run) {
        ch.reconcilePromise = null;
      }
    });
    ch.reconcilePromise = run;
    return run;
  }

  private async runReconcileScreencast(ch: TabScreencastChannel): Promise<void> {
    if (!ch.connection.isConnected()) {
      ch.activeSpec = null;
      return;
    }

    if (!this.wantsFrames(ch)) {
      if (ch.activeSpec !== null) {
        ch.activeSpec = null;
        await ch.connection
          .send("Page.stopScreencast", {}, { sessionId: ch.cdpSessionId, timeoutMs: 2_000 })
          .catch(() => {});
      }
      return;
    }

    const params = computeScreencastParams(this.hasLocalViewer(ch), ch.getViewport?.());
    const desiredSpec = `${params.quality}:${params.maxWidth}x${params.maxHeight}:${params.everyNthFrame}`;
    if (ch.activeSpec === desiredSpec) return;

    if (ch.activeSpec !== null) {
      await ch.connection
        .send("Page.stopScreencast", {}, { sessionId: ch.cdpSessionId, timeoutMs: 2_000 })
        .catch(() => {});
    }

    ch.activeSpec = desiredSpec;
    await ch.connection
      .send("Page.startScreencast", { ...params }, { sessionId: ch.cdpSessionId, timeoutMs: 3_000 })
      .catch(() => {
        ch.activeSpec = null;
      });
  }

  async disposeAll(): Promise<void> {
    for (const tabId of [...this.channels.keys()]) {
      await this.unregisterTab(tabId);
    }
  }
}
