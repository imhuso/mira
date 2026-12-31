import { copyText } from "../../lib/clipboard.ts";
import type {
  BrowserFrameHeader,
  BrowserInputEvent,
  BrowserSelectionResult,
  BrowserTabView,
} from "@mira/ui-api";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  Copy,
  Download,
  ExternalLink,
  Globe,
  Loader2,
  Lock,
  Maximize2,
  MessageSquare,
  Minimize2,
  Monitor,
  MousePointer2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Smartphone,
  Tablet,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  requestComposerAttachPaths,
  requestComposerDraft,
} from "../../lib/composer-focus.ts";
import { isRemoteShell } from "../../lib/core-client.ts";
import { getBrowserViewHost, invoke, isDesktopShell, listen } from "../../lib/shell/index.ts";
import { nativeViewTarget, useNativeBrowserView } from "./native-browser-view.ts";
import { approvalSites, pendingSiteApproval } from "../../lib/approval-display.ts";
import { browserConnectionSecurity, resolveBrowserAddress } from "../../lib/browser-address.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { useCommandsAllowed } from "../../lib/use-command-allowed.ts";
import { usePresence } from "../../lib/use-ui-motion.ts";
import { useBrowserStore } from "../../store/browser-store.ts";
import { useProjectsStore } from "../../store/projects-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";
import { Button } from "../ui/button.tsx";
import { BrowserAgentActivity } from "./BrowserAgentActivity.tsx";
import { BrowserControlBar } from "./BrowserControlBar.tsx";
import { BrowserLoadError } from "./BrowserLoadError.tsx";
import { BrowserStartPage } from "./BrowserStartPage.tsx";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/context-menu.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

const BROWSER_CONTROL_COMMANDS = [
  "browser.open",
  "browser.act",
  "browser.takeover",
  "browser.resume",
  "browser.input",
  "browser.viewport",
  "browser.close",
] as const;

const DESKTOP_SHELL_SHORTCUT_KEYS = new Set(["w", "q", ",", "h", "m"]);
const MAX_RECENT_SITES = 6;
const FRAME_HEADER_DECODER = new TextDecoder();
const CONTEXT_KIND_LABEL_KEY: Record<BrowserTabView["contextKind"], string> = {
  ephemeral: "browser.contextKind.ephemeral",
  fork: "browser.contextKind.fork",
  named: "browser.contextKind.named",
};

function decodeFrameWirePacket(buf: ArrayBuffer): {
  readonly header: BrowserFrameHeader;
  readonly jpegBytes: Uint8Array<ArrayBuffer>;
} | null {
  if (buf.byteLength < 4) return null;
  const view = new DataView(buf);
  const hdrLen = view.getUint32(0, false);
  if (4 + hdrLen > buf.byteLength) return null;
  const bytes = new Uint8Array(buf);
  const hdrText = FRAME_HEADER_DECODER.decode(bytes.subarray(4, 4 + hdrLen));
  const header = JSON.parse(hdrText) as BrowserFrameHeader;
  return {
    header,
    jpegBytes: bytes.subarray(4 + hdrLen),
  };
}

function computeModifiersMask(e: {
  readonly altKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
}): number {
  let m = 0;
  if (e.altKey) m |= 1;
  if (e.ctrlKey) m |= 2;
  if (e.metaKey) m |= 4;
  if (e.shiftKey) m |= 8;
  return m;
}

interface StageGeometry {
  readonly width: number;
  readonly height: number;
}

export interface BrowserInspectorViewProps {
  readonly visible: boolean;
  readonly standaloneWindow?: boolean;
}

export function BrowserInspectorView({
  visible,
  standaloneWindow = false,
}: BrowserInspectorViewProps) {
  const { t } = useTranslation();
  const remoteShell = isRemoteShell();
  const desktopShell = isDesktopShell();
  const canControl = useCommandsAllowed(BROWSER_CONTROL_COMMANDS);

  const tabs = useBrowserStore((s) => s.tabs);
  const selectedTabId = useBrowserStore((s) => s.selectedTabId);
  const profiles = useBrowserStore((s) => s.profiles);
  const unreadActivityTabIds = useBrowserStore((s) => s.unreadActivityTabIds);
  const selectTab = useBrowserStore((s) => s.selectTab);
  const noteUserInteraction = useBrowserStore((s) => s.noteUserInteraction);
  const setInspectorVisible = useBrowserStore((s) => s.setInspectorVisible);
  const markTabSeen = useBrowserStore((s) => s.markTabSeen);
  const refreshAll = useBrowserStore((s) => s.refreshAll);
  const openUrl = useBrowserStore((s) => s.openUrl);
  const act = useBrowserStore((s) => s.act);
  const captureScreenshot = useBrowserStore((s) => s.captureScreenshot);
  const takeoverTab = useBrowserStore((s) => s.takeoverTab);
  const resumeTab = useBrowserStore((s) => s.resumeTab);
  const closeTab = useBrowserStore((s) => s.closeTab);

  const waitingApproval = useSessionStore((s) =>
    s.activeSessionId ? pendingSiteApproval(s.approvalsBySession[s.activeSessionId]) : undefined,
  );
  const sessionCwd = useSessionStore((s) => s.cwd);
  const connectionState = useSessionStore((s) => s.connectionState);
  const activeProjectPath = useProjectsStore((s) => {
    const found = s.projects.find((p) => p.id === s.activeProjectId);
    return found?.path ?? null;
  });
  // "." is the session store's "no project opened" placeholder.
  const effectiveCwd = activeProjectPath ?? (sessionCwd === "." ? undefined : sessionCwd);

  const activeTab: BrowserTabView | undefined = useMemo(
    () => tabs.find((x) => x.id === selectedTabId) ?? tabs[tabs.length - 1],
    [tabs, selectedTabId],
  );
  // Profiles an agent is driving cannot be opened by hand; an agent lease whose tabs are all
  // handed back can.
  const agentBusyProfiles = new Set(
    profiles
      .filter((p) => {
        if (p.lease?.holderKind !== "agent") return false;
        const open = tabs.filter((x) => x.profileId === p.id);
        return (
          open.length === 0 ||
          open.some((x) => x.controlState === "agent" || x.controlState === "paused_auth")
        );
      })
      .map((p) => p.name),
  );
  const agentBusyBadge = (
    <span className="ml-auto shrink-0 pl-2 text-[11px] text-[var(--fg-muted)]">
      {t("browser.agentUsing")}
    </span>
  );
  const [poppedOut, setPoppedOut] = useState(false);
  const [nativePopoutOpen, setNativePopoutOpen] = useState(false);
  const { mounted: popMounted, closing: popClosing } = usePresence(poppedOut, 160);

  const [urlDraft, setUrlDraft] = useState("");
  const [urlEditing, setUrlEditing] = useState(false);
  const [frameMeta, setFrameMeta] = useState<BrowserFrameHeader | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [stageGeo, setStageGeo] = useState<StageGeometry>({ width: 0, height: 0 });
  const [deviceDpr, setDeviceDpr] = useState(() =>
    typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
  );
  /** Why the last address was not opened; `url` is set when taking over would open it. */
  const [refusal, setRefusal] = useState<{ readonly url: string | null } | null>(null);
  const [proxyFocused, setProxyFocused] = useState(false);
  // The expanded sheet sits above Settings, so it steps aside while Settings is open.
  const settingsOpen = useSettingsStore((s) => s.settingsOpen);
  const [tabsOverflow, setTabsOverflow] = useState({ start: false, end: false });
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const leaveHintId = useId();
  const startInputRef = useRef<HTMLInputElement | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameCacheCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameCacheTabIdRef = useRef<string | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const proxyInputRef = useRef<HTMLTextAreaElement | null>(null);
  const streamWsRef = useRef<WebSocket | null>(null);
  const composingRef = useRef(false);
  const lastMouseMoveSentRef = useRef(0);
  const lastViewportSyncKeyRef = useRef<string | null>(null);
  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    multiTouch: boolean;
    dragged: boolean;
  } | null>(null);

  const streamActive = standaloneWindow
    ? true
    : !nativePopoutOpen && (visible || poppedOut);
  const hasActiveTab = Boolean(activeTab);
  const canInteract = hasActiveTab && canControl;
  const showStartPage =
    activeTab?.url === "about:blank" &&
    !activeTab.loading &&
    (activeTab.controlState === "manual" || activeTab.controlState === "idle");

  useEffect(() => {
    setInspectorVisible(streamActive && hasActiveTab);
  }, [streamActive, hasActiveTab, setInspectorVisible]);

  useEffect(() => {
    return () => {
      setInspectorVisible(false);
    };
  }, [setInspectorVisible]);

  // Synchronize detached native OS pop-out window state with the desktop shell
  useEffect(() => {
    if (!desktopShell || standaloneWindow) return;
    let disposed = false;
    void invoke<boolean>("is_browser_popout_open")
      .then((open) => {
        if (!disposed) setNativePopoutOpen(Boolean(open));
      })
      .catch(() => {});
    const unlistenPromise = listen<boolean>(
      "mira://browser-popout-state",
      (ev) => {
        if (!disposed) {
          setNativePopoutOpen(Boolean(ev.payload));
        }
      },
    );
    return () => {
      disposed = true;
      void unlistenPromise.then((fn) => fn());
    };
  }, [desktopShell, standaloneWindow]);

  useEffect(() => {
    if (streamActive) {
      markTabSeen(activeTab?.id ?? null);
      void refreshAll(effectiveCwd);
    }
  }, [streamActive, activeTab?.id, effectiveCwd, markTabSeen, refreshAll]);

  // Typing is only protected within one tab; with no tab, what is typed stays.
  const addressTabIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const switched = addressTabIdRef.current !== activeTab?.id;
    addressTabIdRef.current = activeTab?.id;
    if (switched || (!urlEditing && activeTab)) {
      setUrlDraft(!activeTab || activeTab.url === "about:blank" ? "" : activeTab.url);
    }
  }, [activeTab, urlEditing]);

  // Clear stale frame state when switching tabs
  useEffect(() => {
    setHasFrame(false);
    setFrameMeta(null);
    lastViewportSyncKeyRef.current = null;
    if (canvasRef.current) {
      canvasRef.current.style.cursor = "";
    }
  }, [activeTab?.id]);

  // Repaint cached latest JPEG frame onto the mounted <canvas> when toggling sidebar <-> pop-out modal.
  // The cache belongs to one tab only: never paint another tab's pixels while the new stream connects.
  useLayoutEffect(() => {
    const dst = canvasRef.current;
    if (!dst) return;
    const cache = frameCacheCanvasRef.current;
    if (
      !cache ||
      cache.width <= 0 ||
      cache.height <= 0 ||
      frameCacheTabIdRef.current !== (activeTab?.id ?? null)
    ) {
      dst.getContext("2d")?.clearRect(0, 0, dst.width, dst.height);
      return;
    }
    if (dst.width !== cache.width || dst.height !== cache.height) {
      dst.width = cache.width;
      dst.height = cache.height;
    }
    dst.getContext("2d")?.drawImage(cache, 0, 0);
    setHasFrame(true);
  }, [poppedOut, popMounted, activeTab?.id]);

  // Measure active stage container dimensions via ResizeObserver so DOM highlights align sub-pixel accurately
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const r = el.getBoundingClientRect();
      setStageGeo((prev) =>
        Math.abs(prev.width - r.width) < 0.5 && Math.abs(prev.height - r.height) < 0.5
          ? prev
          : { width: r.width, height: r.height },
      );
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => update());
    ro.observe(el);
    return () => ro.disconnect();
  }, [poppedOut, popMounted, activeTab?.id, streamActive]);

  // Track display DPR changes (e.g. moving window between Retina and external monitor)
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    let mq: MediaQueryList | null = null;
    const attach = () => {
      mq?.removeEventListener("change", onChange);
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      mq.addEventListener("change", onChange);
    };
    const onChange = () => {
      setDeviceDpr(window.devicePixelRatio || 1);
      attach();
    };
    attach();
    return () => {
      mq?.removeEventListener("change", onChange);
    };
  }, []);

  // Debounced (120ms) panel-size + DPR sync to Core (`browser.viewport`)
  useEffect(() => {
    const tabId = activeTab?.id;
    if (
      !tabId ||
      !canControl ||
      !streamActive ||
      connectionState !== "connected" ||
      stageGeo.width <= 0 ||
      stageGeo.height <= 0
    ) {
      // Another viewer may size the page meanwhile, so send ours again on return.
      lastViewportSyncKeyRef.current = null;
      return;
    }
    const width = Math.round(stageGeo.width);
    const height = Math.round(stageGeo.height);
    const dpr = Math.round(deviceDpr * 100) / 100;
    const mode = activeTab?.viewportMode ?? "auto";
    const key =
      mode === "preset"
        ? `${tabId}:preset:${dpr}`
        : `${tabId}:auto:${width}x${height}@${dpr}`;
    if (lastViewportSyncKeyRef.current === key) return;
    const timer = setTimeout(() => {
      lastViewportSyncKeyRef.current = key;
      void getCoreClient()
        .dispatch({
          name: "browser.viewport",
          payload: {
            tabId,
            width,
            height,
            deviceScaleFactor: dpr,
            source: "stage",
          },
        })
        .catch(() => {
          if (lastViewportSyncKeyRef.current === key) {
            lastViewportSyncKeyRef.current = null;
          }
        });
    }, 120);
    return () => clearTimeout(timer);
  }, [
    activeTab?.id,
    activeTab?.viewportMode,
    canControl,
    streamActive,
    connectionState,
    stageGeo.width,
    stageGeo.height,
    deviceDpr,
  ]);

  useEffect(() => setRefusal(null), [activeTab?.id, activeTab?.controlState]);

  const measureTabs = useCallback(() => {
    const list = tablistRef.current;
    if (!list) return;
    const start = list.scrollLeft > 1;
    const end = list.scrollLeft + list.clientWidth < list.scrollWidth - 1;
    setTabsOverflow((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);

  // Keep the active tab in sight when it changes or the panel gets narrower.
  useEffect(() => {
    tablistRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    measureTabs();
  }, [activeTab?.id, tabs.length, stageGeo.width, popMounted, measureTabs]);

  // Allow Esc to dock pop-out modal back to sidebar when focus is not inside an interactive input
  useEffect(() => {
    if (!poppedOut || settingsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLInputElement ||
        (activeEl === proxyInputRef.current && canInteract)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      setPoppedOut(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [poppedOut, canInteract, settingsOpen]);
  const sendStreamInput = useCallback(
    (event: BrowserInputEvent) => {
      const ws = streamWsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", event }));
        return;
      }
      const tabId = activeTab?.id;
      if (!tabId) return;
      void getCoreClient()
        .dispatch({ name: "browser.input", payload: { tabId, event } })
        .catch(() => {});
    },
    [activeTab?.id],
  );

  // The real page replaces the streamed picture while an Electron shell hosts the tab.
  const nativeTarget = nativeViewTarget({
    hasHost: getBrowserViewHost() !== null,
    remote: remoteShell,
    canControl,
    hostTargetId: activeTab?.hostTargetId,
  });
  const native = nativeTarget !== null;

  // Connect `/browser-stream` ONLY when visible (or popped out) and a tab is active (0 viewers -> stopScreencast)
  useEffect(() => {
    const tabId = activeTab?.id;
    if (!streamActive || !tabId || connectionState !== "connected") {
      setHasFrame(false);
      return;
    }

    const endpoint = getCoreClient().getBrowserStreamEndpoint();
    if (!endpoint) return;

    let cancelled = false;
    const ws = new WebSocket(endpoint.streamWsUrl);
    ws.binaryType = "arraybuffer";
    streamWsRef.current = ws;

    ws.onopen = () => {
      if (cancelled) {
        ws.close();
        return;
      }
      ws.send(
        JSON.stringify({
          type: "auth",
          ...(endpoint.token ? { token: endpoint.token } : {}),
          tabId,
        }),
      );
    };

    ws.onmessage = (ev) => {
      if (cancelled) return;
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            text?: string;
            cursor?: string;
          };
          // Still a viewer (idle eviction, agent pointer), without the frames.
          if (msg.type === "ready" && native) {
            ws.send(JSON.stringify({ type: "frames", enabled: false }));
          } else if (msg.type === "clipboard" && typeof msg.text === "string" && msg.text) {
            void copyText(msg.text).catch(() => {});
          } else if (msg.type === "cursor" && typeof msg.cursor === "string") {
            if (canvasRef.current) {
              canvasRef.current.style.cursor = msg.cursor;
            }
          }
        } catch {
          // ignore
        }
        return;
      }

      const decoded = native ? null : decodeFrameWirePacket(ev.data as ArrayBuffer);
      if (!decoded) {
        ws.send("ack");
        return;
      }
      // Only size changes affect layout; plain frames go straight to the canvas.
      setFrameMeta((prev) =>
        prev?.deviceWidth === decoded.header.deviceWidth &&
        prev.deviceHeight === decoded.header.deviceHeight
          ? prev
          : decoded.header,
      );
      const blob = new Blob([decoded.jpegBytes], { type: "image/jpeg" });
      void createImageBitmap(blob)
        .then((bmp) => {
          if (cancelled) {
            bmp.close();
            return;
          }
          // Update offscreen cache so pop-out <-> sidebar transitions repaint instantly with 0 flicker
          if (typeof document !== "undefined") {
            let cache = frameCacheCanvasRef.current;
            if (!cache) {
              cache = document.createElement("canvas");
              frameCacheCanvasRef.current = cache;
            }
            if (cache.width !== bmp.width || cache.height !== bmp.height) {
              cache.width = bmp.width;
              cache.height = bmp.height;
            }
            cache.getContext("2d")?.drawImage(bmp, 0, 0);
            frameCacheTabIdRef.current = tabId;
          }

          const canvas = canvasRef.current;
          if (canvas) {
            if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
              canvas.width = bmp.width;
              canvas.height = bmp.height;
            }
            const ctx2d = canvas.getContext("2d");
            ctx2d?.drawImage(bmp, 0, 0);
            setHasFrame(true);
          }
          bmp.close();
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled && ws.readyState === WebSocket.OPEN) {
            ws.send("ack");
          }
        });
    };

    return () => {
      cancelled = true;
      if (streamWsRef.current === ws) {
        streamWsRef.current = null;
      }
      try {
        ws.close();
      } catch {
        // ignore
      }
    };
  }, [streamActive, activeTab?.id, connectionState, native]);

  // Exact fitted viewport rectangle inside `stageRef` (`object-contain` math)
  const fittedViewport = useMemo(() => {
    if (stageGeo.width <= 0 || stageGeo.height <= 0) return null;
    // Frame metadata left over from streaming says nothing about the native page.
    const meta = native ? null : frameMeta;
    const devW = meta?.deviceWidth ?? activeTab?.viewport.width ?? 1280;
    const devH = meta?.deviceHeight ?? activeTab?.viewport.height ?? 800;
    if (devW <= 0 || devH <= 0) return null;
    const scale = Math.min(stageGeo.width / devW, stageGeo.height / devH);
    const width = devW * scale;
    const height = devH * scale;
    const left = (stageGeo.width - width) / 2;
    const top = (stageGeo.height - height) / 2;
    return { left, top, width, height, scale, devW, devH };
  }, [stageGeo, frameMeta, activeTab?.viewport, native]);

  const loadError = activeTab && !activeTab.loading ? activeTab.loadError : undefined;

  const { still, overlayContainer } = useNativeBrowserView({
    targetId:
      streamActive && connectionState === "connected" && !showStartPage && !loadError
        ? nativeTarget
        : null,
    stageRef,
    place: fittedViewport,
    overlayActive: activeTab?.controlState === "agent",
    onUserInput: () => {
      noteUserInteraction();
      const ws = streamWsRef.current;
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "human-activity" }));
    },
  });
  // Sites the tab's profile has signed in to; without a tab, those of every profile.
  const recentSites = useMemo(() => {
    const own = profiles.filter((p) => !activeTab || p.id === activeTab.profileId);
    const sorted = [...own].sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
    return [...new Set(sorted.flatMap((p) => p.boundOrigins))].slice(0, MAX_RECENT_SITES);
  }, [profiles, activeTab?.profileId, activeTab === undefined]);

  /**
   * Maps a client `(clientX, clientY)` point inside `<canvas>` (`object-contain`)
   * into remote page CSS coordinates `(x, y)`.
   */
  const mapClientToDeviceCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;

      const devW = frameMeta?.deviceWidth ?? activeTab?.viewport.width ?? 1280;
      const devH = frameMeta?.deviceHeight ?? activeTab?.viewport.height ?? 800;
      const scale = Math.min(rect.width / devW, rect.height / devH);
      const renderedW = devW * scale;
      const renderedH = devH * scale;
      const padX = (rect.width - renderedW) / 2;
      const padY = (rect.height - renderedH) / 2;

      const relX = (clientX - rect.left - padX) / scale;
      const relY = (clientY - rect.top - padY) / scale;
      return {
        x: Math.max(0, Math.min(devW, Math.round(relX))),
        y: Math.max(0, Math.min(devH, Math.round(relY))),
      };
    },
    [frameMeta, activeTab?.viewport],
  );

  const handleNavigateSubmit = async (raw?: string) => {
    const target = (raw ?? urlDraft).trim();
    if (!target) return;
    const normalized = resolveBrowserAddress(target);
    if (normalized === null || activeTab?.controlState === "agent") {
      setRefusal({ url: normalized });
      return;
    }
    await openAddress(normalized);
  };

  const openAddress = async (url: string) => {
    setRefusal(null);
    setBusyAction("nav");
    setUrlEditing(false);
    try {
      await openUrl({
        url,
        tabId: activeTab?.id,
        cwd: effectiveCwd,
      });
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleOpenNewManualTab = async (profileName?: string) => {
    setBusyAction("new");
    try {
      await openUrl({
        url: "about:blank",
        ...(profileName ? { profile: profileName } : {}),
        cwd: effectiveCwd,
      });
      requestAnimationFrame(() => (startInputRef.current ?? urlInputRef.current)?.focus());
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleScreenshotToComposer = async () => {
    if (!activeTab) return;
    setBusyAction("shot");
    try {
      const shot = await captureScreenshot(activeTab.id);
      if (standaloneWindow && desktopShell) {
        await invoke("forward_browser_screenshot_to_main", {
          path: shot.path,
        });
        toast.success(t("browser.screenshotAddedToast"));
      } else if (!remoteShell) {
        requestComposerAttachPaths([shot.path]);
        toast.success(t("browser.screenshotAddedToast"));
      } else {
        let previewBase64: string | undefined;
        try {
          const dataUrl = canvasRef.current?.toDataURL("image/png");
          if (dataUrl?.includes(",")) {
            previewBase64 = dataUrl.split(",")[1];
          }
        } catch {
          // ignore canvas export errors
        }
        requestComposerDraft("", [
          {
            type: "image",
            path: shot.path,
            name: `browser-${Date.now()}.png`,
            mimeType: "image/png",
            ...(previewBase64 ? { content: previewBase64 } : {}),
          },
        ]);
        toast.success(t("browser.screenshotAddedToast"));
      }
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDownloadCanvasPng = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.toBlob((blob) => {
      if (!blob) return;
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = `mira-browser-${Date.now()}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(objUrl), 2_000);
    }, "image/png");
  };

  const handleTakeover = async () => {
    if (!activeTab) return false;
    setBusyAction("takeover");
    try {
      await takeoverTab(activeTab.id);
      setTimeout(() => proxyInputRef.current?.focus(), 30);
      return true;
    } catch (err) {
      toast.error(formatUserError(err, t));
      return false;
    } finally {
      setBusyAction(null);
    }
  };

  const handleResume = async () => {
    if (!activeTab) return;
    setBusyAction("resume");
    try {
      await resumeTab(activeTab.id);
    } catch (err) {
      toast.error(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevealWindow = async () => {
    if (!activeTab) return;
    try {
      await getCoreClient().dispatch({
        name: "browser.reveal",
        payload: { tabId: activeTab.id },
      });
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleViewportPreset = async (
    width: number,
    height: number,
    mobile: boolean,
  ) => {
    if (!activeTab) return;
    lastViewportSyncKeyRef.current = null;
    try {
      await act({
        kind: "resize",
        tabId: activeTab.id,
        width,
        height,
        mobile,
        deviceScaleFactor: mobile ? 2 : Math.round(deviceDpr * 100) / 100,
      });
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleFitViewportToPanel = async () => {
    if (!activeTab) return;
    const width = Math.max(320, Math.round(stageGeo.width || activeTab.viewport.width));
    const height = Math.max(240, Math.round(stageGeo.height || activeTab.viewport.height));
    lastViewportSyncKeyRef.current = null;
    try {
      await getCoreClient().dispatch({
        name: "browser.viewport",
        payload: {
          tabId: activeTab.id,
          width,
          height,
          deviceScaleFactor: Math.round(deviceDpr * 100) / 100,
          mode: "auto",
          source: "user",
        },
      });
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleQuoteToComposer = async () => {
    if (!activeTab) return;
    try {
      const sel = await getCoreClient().query<
        { readonly tabId: string },
        BrowserSelectionResult
      >({ name: "browser.selection", params: { tabId: activeTab.id } });
      const url = sel.url || activeTab.url;
      const title = (sel.title || activeTab.title || url).trim();
      const trimmed = sel.text.trim();
      const snippet = trimmed
        ? `${trimmed
            .split(/\r?\n/)
            .map((line) => `> ${line}`)
            .join("\n")}\n\n${url}`
        : `[${title}](${url})`;
      if (standaloneWindow && desktopShell) {
        await copyText(snippet);
        toast.success(t("browser.quoteCopiedToast"));
        return;
      }
      requestComposerDraft(snippet, undefined, { append: true });
      toast.success(t("browser.quoteAddedToast"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleCopySelection = async () => {
    if (!activeTab) return;
    try {
      const sel = await getCoreClient().query<
        { readonly tabId: string },
        BrowserSelectionResult
      >({ name: "browser.selection", params: { tabId: activeTab.id } });
      if (!sel.text) {
        toast.message(t("browser.selectionEmptyToast"));
        return;
      }
      await copyText(sel.text);
      toast.success(t("browser.copiedToast"));
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleOpenOrFocusNativePopout = async () => {
    try {
      await invoke("open_browser_popout_window", {
        tabId: activeTab?.id ?? null,
        title: activeTab?.title || null,
      });
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleDockFromNativePopout = async () => {
    try {
      await invoke("close_browser_popout_window");
    } catch (err) {
      toast.error(formatUserError(err, t));
    }
  };

  const handleToggleWindowExpand = (currentlyExpandedSurface: boolean) => {
    if (desktopShell) {
      if (currentlyExpandedSurface || standaloneWindow || nativePopoutOpen) {
        void handleDockFromNativePopout();
      } else {
        void handleOpenOrFocusNativePopout();
      }
      return;
    }
    setPoppedOut(!currentlyExpandedSurface);
  };

  const handleTakeoverAndOpen = async (url: string) => {
    if (await handleTakeover()) await openAddress(url);
  };

  // The panel's own tab headers sit outside this view, so their Cmd/Ctrl+L is caught at the window.
  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "l") return;
      if (!(e.target instanceof Element) || !e.target.closest("[data-inspector-panel]")) return;
      e.preventDefault();
      urlInputRef.current?.focus();
      urlInputRef.current?.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible]);

  /**
   * Leaves the page: to the first stop of the control bar, else the address bar.
   * The page input sits right before the bar and forwards Tab, so anything the bar
   * holds before this landing spot could not be tabbed to.
   */
  const focusOutOfPage = (surface: Element | null) => {
    const stop = surface?.querySelector<HTMLElement>(
      '[data-browser-control-bar] [tabindex="0"], [data-browser-control-bar] button:not(:disabled)',
    );
    (stop ?? urlInputRef.current)?.focus();
  };

  const security = browserConnectionSecurity(activeTab?.url ?? "");
  const renderWorkbenchSurface = (inModal: boolean) => (
    <div
      data-browser-surface
      onKeyDown={(e) => {
        if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "l") return;
        e.preventDefault();
        e.stopPropagation();
        urlInputRef.current?.focus();
        urlInputRef.current?.select();
      }}
      className={cn(
        "flex h-full min-h-0 flex-1 flex-col select-none",
        inModal ? "bg-[var(--surface-raised)]" : "bg-[var(--bg-sidebar)]",
      )}
    >
      {/* External CDP unprotected warning banner */}
      {activeTab?.externalCdp && (
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-3 py-1.5 text-[11.5px] text-[var(--warning)]">
          <ShieldAlert className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="truncate">{t("browser.externalCdpBanner")}</span>
        </div>
      )}

      {/* Multi-Tab Strip (Fixed h-9, Zero Layout Shift) */}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-[var(--border)] px-2">
        <div
          role="tablist"
          ref={tablistRef}
          onScroll={measureTabs}
          style={
            tabsOverflow.start || tabsOverflow.end
              ? {
                  maskImage: `linear-gradient(to right, ${tabsOverflow.start ? "transparent, black 28px" : "black"}, ${tabsOverflow.end ? "black calc(100% - 28px), transparent" : "black"})`,
                }
              : undefined
          }
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar"
        >
          {tabs.map((item, index) => {
            const isSelected = item.id === activeTab?.id;
            return (
              <div
                key={item.id}
                role="tab"
                tabIndex={isSelected ? 0 : -1}
                aria-selected={isSelected}
                onClick={() => {
                  noteUserInteraction();
                  selectTab(item.id);
                }}
                onKeyDown={(e) => {
                  // Keys pressed on the close button belong to it.
                  if (e.target !== e.currentTarget) return;
                  const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
                  if (step !== 0) {
                    e.preventDefault();
                    const next = (index + step + tabs.length) % tabs.length;
                    noteUserInteraction();
                    selectTab(tabs[next]!.id);
                    (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
                  } else if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    noteUserInteraction();
                    selectTab(item.id);
                  }
                }}
                className={cn(
                  "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] pr-1 pl-2 text-[12px] transition-colors duration-[120ms]",
                  inModal ? "max-w-[240px]" : "max-w-[168px]",
                  isSelected
                    ? "bg-[var(--selected)] font-medium text-[var(--fg)]"
                    : "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]",
                )}
              >
                {item.controlState === "agent" ? (
                  <span className="relative inline-flex size-3 shrink-0">
                    <MousePointer2 className="size-3 text-[var(--accent)]" strokeWidth={1.5} />
                    {item.loading && (
                      <span className="absolute -inset-[3px] animate-spin rounded-full border border-transparent border-t-[var(--accent)] border-r-[var(--accent)] motion-reduce:animate-none" />
                    )}
                  </span>
                ) : item.loading ? (
                  <Loader2 className="size-3 shrink-0 animate-spin text-[var(--accent)] motion-reduce:animate-none" strokeWidth={1.5} />
                ) : item.controlState === "paused_auth" ? (
                  <Lock className="size-3 shrink-0 text-[var(--warning)]" strokeWidth={1.5} />
                ) : item.icon ? (
                  <img src={item.icon} alt="" className="size-3 shrink-0 rounded-[2px]" />
                ) : (
                  <Globe className="size-3 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
                )}
                <span className="truncate">
                  {item.url === "about:blank"
                    ? t("browser.newTab")
                    : item.title || item.url}
                </span>
                {!isSelected && unreadActivityTabIds.includes(item.id) && (
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-[var(--accent)]"
                  />
                )}
                {canControl && (
                  <button
                    type="button"
                    aria-label={t("common.close")}
                    onClick={(e) => {
                      e.stopPropagation();
                      void closeTab(item.id);
                    }}
                    className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                  >
                    <X className="size-2.5" strokeWidth={1.5} />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {canControl && (
          <DropdownMenu>
            <Tooltip content={t("browser.newTab")} side="bottom">
              <DropdownMenuTrigger asChild>
                <IconButton
                  size="sm"
                  label={t("browser.newTab")}
                  disabled={busyAction === "new"}
                >
                  <Plus className="size-3.5" strokeWidth={1.5} />
                </IconButton>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuLabel>{t("browser.openWithProfile")}</DropdownMenuLabel>
              {effectiveCwd && (
                <DropdownMenuItem
                  disabled={agentBusyProfiles.has("default")}
                  onSelect={() => void handleOpenNewManualTab()}
                >
                  <Lock className="size-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
                  <span className="min-w-0 truncate">{t("browser.projectProfile")}</span>
                  {agentBusyProfiles.has("default") && agentBusyBadge}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => void handleOpenNewManualTab("ephemeral")}>
                <Globe className="size-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
                <span>{t("browser.ephemeralProfile")}</span>
              </DropdownMenuItem>
              {profiles.filter((p) => !p.declaredOnly).length > 0 && <DropdownMenuSeparator />}
              {profiles
                .filter((p) => !p.declaredOnly)
                .map((prof) => (
                  <DropdownMenuItem
                    key={prof.id}
                    disabled={agentBusyProfiles.has(prof.name)}
                    onSelect={() => void handleOpenNewManualTab(prof.name)}
                  >
                    <Lock className="size-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />
                    <span className="min-w-0 truncate">{prof.name}</span>
                    {agentBusyProfiles.has(prof.name) && agentBusyBadge}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {/* Pop-out (native detached OS window on Desktop / full-screen sheet on Remote) / Dock toggle button */}
        <Tooltip
          content={
            inModal || standaloneWindow
              ? t("browser.collapseToSidebar")
              : t("browser.expandWindow")
          }
          side="bottom"
        >
          <IconButton
            size="sm"
            label={
              inModal || standaloneWindow
                ? t("browser.collapseToSidebar")
                : t("browser.expandWindow")
            }
            onClick={() => handleToggleWindowExpand(inModal || standaloneWindow)}
          >
            {inModal || standaloneWindow ? (
              <Minimize2 className="size-3.5" strokeWidth={1.5} />
            ) : (
              <Maximize2 className="size-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
        </Tooltip>
      </div>

      {/* Fixed-height Navigation & Viewport Toolbar (h-10, Zero Layout Shift) */}
      <div className="relative flex h-10 shrink-0 items-center gap-1.5 border-b border-[var(--border)] px-2.5">
        {activeTab?.loading && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 -bottom-px h-0.5 overflow-hidden"
          >
            <div className="mira-browser-loading h-full w-1/3 bg-[var(--accent)]" />
          </div>
        )}
        <IconButton
          size="sm"
          label={t("browser.back")}
          disabled={!canInteract}
          onClick={() => {
            if (!activeTab) return;
            noteUserInteraction();
            void act({ kind: "back", tabId: activeTab.id });
          }}
        >
          <ArrowLeft className="size-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="sm"
          label={t("browser.forward")}
          disabled={!canInteract}
          onClick={() => {
            if (!activeTab) return;
            noteUserInteraction();
            void act({ kind: "forward", tabId: activeTab.id });
          }}
        >
          <ArrowRight className="size-3.5" strokeWidth={1.5} />
        </IconButton>
        <IconButton
          size="sm"
          label={t("browser.reload")}
          disabled={!canInteract}
          onClick={() => {
            if (!activeTab) return;
            noteUserInteraction();
            void act({ kind: "reload", tabId: activeTab.id });
          }}
        >
          <RefreshCw className="size-3.5" strokeWidth={1.5} />
        </IconButton>
        {/* Address bar */}
        <form
          className="relative min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canControl) return;
            void handleNavigateSubmit();
          }}
        >
          {activeTab && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t("browser.siteInfo")}
                  className="absolute top-1 left-1 inline-flex size-5 items-center justify-center rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                >
                  {security === "secure" ? (
                    <Lock className="size-3" strokeWidth={1.5} />
                  ) : security === "insecure" ? (
                    <ShieldAlert className="size-3 text-[var(--warning)]" strokeWidth={1.5} />
                  ) : (
                    <Globe className="size-3" strokeWidth={1.5} />
                  )}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-60">
                <DropdownMenuLabel>{t(`browser.security.${security}`)}</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>
                  {`${t("browser.profileBadgeLabel")}: ${activeTab.profileName} (${t(CONTEXT_KIND_LABEL_KEY[activeTab.contextKind])})`}
                </DropdownMenuLabel>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <input
            ref={urlInputRef}
            type="text"
            value={urlDraft}
            readOnly={!canControl}
            placeholder={t("browser.urlPlaceholder")}
            aria-label={t("browser.addressBar")}
            onFocus={() => {
              setUrlEditing(true);
              noteUserInteraction();
            }}
            onBlur={() => setUrlEditing(false)}
            onChange={(e) => {
              noteUserInteraction();
              setUrlDraft(e.target.value);
            }}
            className={cn("ui-input h-7 w-full rounded-[6.5px] text-[12px]", activeTab && "pl-7")}
          />
        </form>

        {/* Viewport Presets */}
        {activeTab && canControl && (
          <DropdownMenu>
            <Tooltip content={t("browser.viewportPresets")} side="bottom">
              <DropdownMenuTrigger asChild>
                <IconButton size="sm" label={t("browser.viewportPresets")}>
                  {activeTab.viewport.mobile ? (
                    <Smartphone className="size-3.5" strokeWidth={1.5} />
                  ) : (
                    <Monitor className="size-3.5" strokeWidth={1.5} />
                  )}
                </IconButton>
              </DropdownMenuTrigger>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuLabel>{t("browser.viewportPresets")}</DropdownMenuLabel>
              <DropdownMenuItem onSelect={() => void handleFitViewportToPanel()}>
                <Maximize2 className="size-3.5 shrink-0" strokeWidth={1.5} />
                <span className="flex-1">{t("browser.viewport.fitPanel")}</span>
                {(activeTab.viewportMode ?? "auto") === "auto" && (
                  <Check className="size-3.5 shrink-0 text-[var(--accent)]" strokeWidth={1.75} />
                )}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => void handleViewportPreset(1280, 800, false)}>
                <Monitor className="size-3.5 shrink-0" strokeWidth={1.5} />
                <span>{t("browser.viewport.desktop")} · 1280×800</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void handleViewportPreset(768, 1024, false)}>
                <Tablet className="size-3.5 shrink-0" strokeWidth={1.5} />
                <span>{t("browser.viewport.tablet")} · 768×1024</span>
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void handleViewportPreset(390, 844, true)}>
                <Smartphone className="size-3.5 shrink-0" strokeWidth={1.5} />
                <span>{t("browser.viewport.mobile")} · 390×844</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {/* Add screenshot to conversation */}
        <Tooltip content={t("browser.screenshotToChat")} side="bottom">
          <IconButton
            size="sm"
            label={t("browser.screenshotToChat")}
            disabled={!activeTab || busyAction === "shot"}
            onClick={() => void handleScreenshotToComposer()}
          >
            <Camera className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        </Tooltip>

        {/* Capability-graded action: Mac system browser vs Remote screenshot download */}
        {!remoteShell ? (
          <Tooltip content={t("browser.openExternal")} side="bottom">
            <IconButton
              size="sm"
              label={t("browser.openExternal")}
              disabled={!activeTab || !/^https?:\/\//i.test(activeTab.url)}
              onClick={() => activeTab && void openExternalUrl(activeTab.url)}
            >
              <ExternalLink className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          </Tooltip>
        ) : (
          <Tooltip content={t("browser.downloadScreenshot")} side="bottom">
            <IconButton
              size="sm"
              label={t("browser.downloadScreenshot")}
              disabled={!hasFrame}
              onClick={handleDownloadCanvasPng}
            >
              <Download className="size-3.5" strokeWidth={1.5} />
            </IconButton>
          </Tooltip>
        )}
      </div>

      {refusal && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-3 py-1.5 text-[11.5px] text-[var(--fg)]"
        >
          <span className="min-w-0 flex-1">
            {t(refusal.url === null ? "browser.unsupportedAddress" : "browser.agentHoldsAddress")}
          </span>
          {refusal.url !== null && (
            <Button
              size="sm"
              variant="primary"
              disabled={busyAction !== null}
              onClick={() => void handleTakeoverAndOpen(refusal.url!)}
              className="h-7 rounded-full px-2.5 text-[11.5px]"
            >
              {t("browser.takeoverAndOpen")}
            </Button>
          )}
        </div>
      )}

      {/* Main Viewport Stage */}
      {!activeTab ? (
        <BrowserStartPage
          inputRef={startInputRef}
          recentSites={recentSites}
          onNavigate={canControl ? (url) => void handleNavigateSubmit(url) : undefined}
          onNewTab={canControl ? () => void handleOpenNewManualTab() : undefined}
        />
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
        {showStartPage && (
          <div className="absolute inset-0 z-30 flex flex-col">
            <BrowserStartPage
              key={activeTab.id}
              tabId={activeTab.id}
              inputRef={startInputRef}
              recentSites={recentSites}
              onNavigate={canControl ? (url) => void handleNavigateSubmit(url) : undefined}
            />
          </div>
        )}
        {loadError && (
          <div className="absolute inset-0 z-30 flex flex-col">
            <BrowserLoadError
              url={activeTab.url}
              error={loadError}
              retrying={busyAction === "nav"}
              onRetry={canControl ? () => void handleNavigateSubmit(activeTab.url) : undefined}
              onOpenRules={
                standaloneWindow
                  ? undefined
                  : () => {
                      setPoppedOut(false);
                      useSettingsStore.getState().openSettingsItem("browser.rules");
                    }
              }
            />
          </div>
        )}
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              ref={stageRef}
              className={cn(
                "relative flex min-h-0 flex-1 touch-none items-center justify-center bg-[var(--bg)]",
                "overflow-hidden",
              )}
              onMouseDown={(e) => {
                if (!canInteract || e.button === 2) return;
                noteUserInteraction();
                const pt = mapClientToDeviceCoords(e.clientX, e.clientY);
                if (!pt) return;
                proxyInputRef.current?.focus({ preventScroll: true });
                const button = e.button === 1 ? "middle" : "left";
                // On window, so releasing outside the page still ends the drag.
                window.addEventListener(
                  "mouseup",
                  (up) => {
                    const end = mapClientToDeviceCoords(up.clientX, up.clientY) ?? pt;
                    sendStreamInput({
                      kind: "mouse",
                      type: "mouseReleased",
                      x: end.x,
                      y: end.y,
                      button,
                      clickCount: Math.max(1, up.detail || 1),
                      modifiers: computeModifiersMask(up),
                    });
                  },
                  { once: true },
                );
                sendStreamInput({
                  kind: "mouse",
                  type: "mousePressed",
                  x: pt.x,
                  y: pt.y,
                  button,
                  clickCount: Math.max(1, e.detail || 1),
                  modifiers: computeModifiersMask(e),
                });
              }}
              onMouseMove={(e) => {
                if (!canInteract) return;
                const now = performance.now();
                if (now - lastMouseMoveSentRef.current < 16) return;
                lastMouseMoveSentRef.current = now;
                const pt = mapClientToDeviceCoords(e.clientX, e.clientY);
                if (!pt) return;
                sendStreamInput({
                  kind: "mouse",
                  type: "mouseMoved",
                  x: pt.x,
                  y: pt.y,
                  button: e.buttons & 1 ? "left" : e.buttons & 4 ? "middle" : "none",
                  modifiers: computeModifiersMask(e),
                });
              }}
              onWheel={(e) => {
                if (!canInteract) return;
                noteUserInteraction();
                const pt = mapClientToDeviceCoords(e.clientX, e.clientY);
                if (!pt) return;
                sendStreamInput({
                  kind: "wheel",
                  x: pt.x,
                  y: pt.y,
                  deltaX: e.deltaX,
                  deltaY: e.deltaY,
                  modifiers: computeModifiersMask(e),
                });
              }}
              onTouchStart={(e) => {
                if (!canInteract || e.touches.length === 0) return;
                noteUserInteraction();
                const midX =
                  e.touches.length >= 2
                    ? (e.touches[0]!.clientX + e.touches[1]!.clientX) / 2
                    : e.touches[0]!.clientX;
                const midY =
                  e.touches.length >= 2
                    ? (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2
                    : e.touches[0]!.clientY;
                touchStateRef.current = {
                  startX: midX,
                  startY: midY,
                  lastX: midX,
                  lastY: midY,
                  multiTouch: e.touches.length >= 2,
                  dragged: false,
                };
              }}
              onTouchMove={(e) => {
                if (!canInteract || !touchStateRef.current || e.touches.length === 0) return;
                const st = touchStateRef.current;
                if (e.touches.length >= 2) st.multiTouch = true;
                const curX =
                  e.touches.length >= 2
                    ? (e.touches[0]!.clientX + e.touches[1]!.clientX) / 2
                    : e.touches[0]!.clientX;
                const curY =
                  e.touches.length >= 2
                    ? (e.touches[0]!.clientY + e.touches[1]!.clientY) / 2
                    : e.touches[0]!.clientY;
                if (!st.dragged && Math.hypot(curX - st.startX, curY - st.startY) >= 10) {
                  st.dragged = true;
                }
                if (st.dragged || st.multiTouch) {
                  const dx = st.lastX - curX;
                  const dy = st.lastY - curY;
                  st.lastX = curX;
                  st.lastY = curY;
                  const pt = mapClientToDeviceCoords(curX, curY);
                  if (pt && (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5)) {
                    sendStreamInput({
                      kind: "wheel",
                      x: pt.x,
                      y: pt.y,
                      deltaX: Math.round(dx * 1.5),
                      deltaY: Math.round(dy * 1.5),
                    });
                  }
                }
              }}
              onTouchEnd={(e) => {
                if (!canInteract || !touchStateRef.current) return;
                const st = touchStateRef.current;
                touchStateRef.current = null;
                if (st.dragged || st.multiTouch) return;
                const changed = e.changedTouches[0];
                if (!changed) return;
                if (
                  Math.hypot(changed.clientX - st.startX, changed.clientY - st.startY) < 10
                ) {
                  const pt = mapClientToDeviceCoords(changed.clientX, changed.clientY);
                  if (pt) {
                    proxyInputRef.current?.focus({ preventScroll: true });
                    sendStreamInput({
                      kind: "mouse",
                      type: "mousePressed",
                      x: pt.x,
                      y: pt.y,
                      button: "left",
                      clickCount: 1,
                    });
                    sendStreamInput({
                      kind: "mouse",
                      type: "mouseReleased",
                      x: pt.x,
                      y: pt.y,
                      button: "left",
                      clickCount: 1,
                    });
                  }
                }
              }}
            >
              <canvas
                ref={canvasRef}
                style={
                  fittedViewport
                    ? {
                        width: `${fittedViewport.width}px`,
                        height: `${fittedViewport.height}px`,
                      }
                    : undefined
                }
                className={cn(
                  "max-h-full max-w-full object-contain",
                  native && "hidden",
                  canInteract ? "cursor-auto" : "cursor-default",
                )}
              />

              {native && still && fittedViewport && (
                <img
                  src={still}
                  alt=""
                  style={{
                    left: `${fittedViewport.left}px`,
                    top: `${fittedViewport.top}px`,
                    width: `${fittedViewport.width}px`,
                    height: `${fittedViewport.height}px`,
                  }}
                  className="pointer-events-none absolute"
                />
              )}

              {!native && !hasFrame && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-[12px] text-[var(--fg-subtle)]">
                  <Loader2 className="mr-2 size-3.5 animate-spin" strokeWidth={1.5} />
                  <span>{t("browser.connectingStream")}</span>
                </div>
              )}

              {/* Transparent IME & Keyboard Input Proxy <textarea> (co-browsing + manual / paused_auth) */}
              {canInteract && (
                <textarea
                  ref={proxyInputRef}
                  data-owns-escape
                  aria-label={t("browser.inputProxyAria")}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  value=""
                  onChange={(e) => {
                    if (composingRef.current) return;
                    noteUserInteraction();
                    const val = e.target.value;
                    if (val) {
                      sendStreamInput({ kind: "insertText", text: val });
                    }
                  }}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionUpdate={(e) => {
                    const txt = e.data || "";
                    sendStreamInput({
                      kind: "imeComposition",
                      text: txt,
                      selectionStart: txt.length,
                      selectionEnd: txt.length,
                    });
                  }}
                  onCompositionEnd={(e) => {
                    composingRef.current = false;
                    noteUserInteraction();
                    if (e.data) {
                      sendStreamInput({ kind: "insertText", text: e.data });
                    }
                  }}
                  onPaste={(e) => {
                    e.preventDefault();
                    noteUserInteraction();
                    const pasted = e.clipboardData.getData("text/plain");
                    if (pasted) {
                      sendStreamInput({ kind: "insertText", text: pasted });
                    }
                  }}
                  aria-describedby={activeTab.controlState === "agent" ? undefined : leaveHintId}
                  onFocus={() => setProxyFocused(true)}
                  onBlur={() => {
                    setProxyFocused(false);
                    sendStreamInput({ kind: "releaseModifiers" });
                  }}
                  onKeyDown={(e) => {
                if (composingRef.current || e.nativeEvent.isComposing) return;
                const low = e.key.toLowerCase();
                // While the agent drives, Tab moves focus through Mira, not the page.
                if (e.key === "Tab" && activeTab.controlState === "agent") return;
                if (e.key === "Escape" && e.shiftKey) {
                  e.preventDefault();
                  focusOutOfPage(e.currentTarget.closest("[data-browser-surface]"));
                  return;
                }
                // Left to the panel, which focuses the address bar.
                if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && low === "l") return;
                if (e.metaKey && !e.altKey && DESKTOP_SHELL_SHORTCUT_KEYS.has(low)) {
                  return;
                }
                if ((e.metaKey || e.ctrlKey) && low === "v") {
                  return;
                }
                if ((e.metaKey || e.ctrlKey) && low === "c") {
                  e.preventDefault();
                  sendStreamInput({ kind: "copySelection" });
                  return;
                }

                const modifiers = computeModifiersMask(e);
                const commands: string[] = [];
                if ((e.metaKey || e.ctrlKey) && low === "a") commands.push("selectAll");
                if ((e.metaKey || e.ctrlKey) && low === "z") {
                  commands.push(e.shiftKey ? "redo" : "undo");
                }
                if ((e.metaKey || e.ctrlKey) && low === "x") commands.push("cut");

                if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
                  return;
                }

                e.preventDefault();
                noteUserInteraction();
                // Enter must carry its char so pages see a real keypress (form submit / newline).
                const isEnter = e.key === "Enter";
                sendStreamInput({
                  kind: "key",
                  type: isEnter ? "keyDown" : "rawKeyDown",
                  key: e.key,
                  code: e.code,
                  windowsVirtualKeyCode: e.keyCode,
                  modifiers,
                  ...(isEnter ? { text: "\r" } : {}),
                  ...(commands.length > 0 ? { commands } : {}),
                });
              }}
              onKeyUp={(e) => {
                if (composingRef.current) return;
                if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
                  return;
                }
                sendStreamInput({
                  kind: "key",
                  type: "keyUp",
                  key: e.key,
                  code: e.code,
                  windowsVirtualKeyCode: e.keyCode,
                  modifiers: computeModifiersMask(e),
                });
              }}
              className="pointer-events-none fixed -top-24 -left-24 size-1 opacity-0"
            />
          )}

          <BrowserAgentActivity
            key={activeTab.id}
            tabId={activeTab.id}
            controlState={activeTab.controlState}
            live={connectionState === "connected" && !loadError}
            place={fittedViewport}
            native={native}
            overlayContainer={overlayContainer}
          />
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-48">
            <ContextMenuItem onSelect={() => void handleQuoteToComposer()}>
              <MessageSquare className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span>{t("browser.contextMenu.quote")}</span>
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void handleCopySelection()}>
              <Copy className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span>{t("browser.contextMenu.copy")}</span>
            </ContextMenuItem>
            <ContextMenuItem
              disabled={busyAction === "shot"}
              onSelect={() => void handleScreenshotToComposer()}
            >
              <Camera className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span>{t("browser.contextMenu.screenshot")}</span>
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              disabled={!canInteract}
              onSelect={() => {
                noteUserInteraction();
                void act({ kind: "reload", tabId: activeTab.id });
              }}
            >
              <RefreshCw className="size-3.5 shrink-0" strokeWidth={1.5} />
              <span>{t("browser.contextMenu.reload")}</span>
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
        </div>
      )}

      {waitingApproval && (
        <div
          role="status"
          className="border-t border-[var(--border)] px-3 py-2 text-[12px] leading-[18px] text-[var(--fg-muted)]"
        >
          <p>{t("browser.awaitingSiteApproval")}</p>
          <p className="font-mono text-[var(--fg)] [overflow-wrap:anywhere]">
            {approvalSites(waitingApproval.detail).join(", ")}
          </p>
        </div>
      )}

      {activeTab && (
        <BrowserControlBar
          controlState={activeTab.controlState}
          canControl={canControl}
          canHandBack={Boolean(activeTab.ownerSessionId)}
          isolatedFromProfile={activeTab.isolatedFromProfile}
          profile={
            activeTab.contextKind === "ephemeral"
              ? t("browser.temporaryEnvironment")
              : activeTab.profileName
          }
          profileKind={t(CONTEXT_KIND_LABEL_KEY[activeTab.contextKind])}
          host={activeTab.host}
          busy={busyAction}
          keyboardHint={
            canInteract && activeTab.controlState !== "agent"
              ? { id: leaveHintId, visible: proxyFocused }
              : undefined
          }
          onTakeover={() => void handleTakeover()}
          onResume={() => void handleResume()}
          onReveal={
            activeTab.headed && !remoteShell ? () => void handleRevealWindow() : undefined
          }
        />
      )}
    </div>
  );

  const popoutModal =
    popMounted && !settingsOpen && typeof document !== "undefined"
      ? createPortal(
          <div
            data-closing={popClosing ? "true" : undefined}
            className="ui-backdrop fixed inset-0 z-[60] flex items-center justify-center p-2 sm:p-5"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget && !popClosing) {
                setPoppedOut(false);
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={activeTab?.title || t("browser.emptyTitle")}
              data-closing={popClosing ? "true" : undefined}
              className="ui-pop flex h-[min(92vh,920px)] w-[min(96vw,1380px)] flex-col overflow-hidden rounded-[14px] border border-[var(--border-strong)] bg-[var(--surface-raised)] shadow-[var(--shadow-pop)]"
            >
              {renderWorkbenchSurface(true)}
            </div>
          </div>,
          document.body,
        )
      : null;

  if (standaloneWindow) {
    return renderWorkbenchSurface(true);
  }

  const isDockedOut = nativePopoutOpen || poppedOut;

  return (
    <>
      {isDockedOut ? (
        <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-[var(--bg-sidebar)] px-6 text-center select-none">
          <div className="flex size-8 items-center justify-center rounded-[8px] border border-[var(--border)] bg-[var(--control-bg)] text-[var(--accent)]">
            <Maximize2 className="size-4" strokeWidth={1.5} />
          </div>
          <div className="space-y-1">
            <p className="text-[13px] font-medium text-[var(--fg)]">
              {t("browser.poppedOutTitle")}
            </p>
            <p className="max-w-[260px] text-[12px] leading-[18px] text-[var(--fg-muted)]">
              {t("browser.poppedOutHint")}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {nativePopoutOpen && (
              <Button
                size="sm"
                variant="primary"
                onClick={() => void handleOpenOrFocusNativePopout()}
              >
                <ExternalLink className="size-3.5" strokeWidth={1.5} />
                <span>{t("browser.focusPopoutWindow")}</span>
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                if (nativePopoutOpen) {
                  void handleDockFromNativePopout();
                } else {
                  setPoppedOut(false);
                }
              }}
            >
              <Minimize2 className="size-3.5" strokeWidth={1.5} />
              <span>{t("browser.collapseToSidebar")}</span>
            </Button>
          </div>
        </div>
      ) : (
        renderWorkbenchSurface(false)
      )}
      {popoutModal}
    </>
  );
}
