import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import {
  BROWSER_VIEW_CHANNEL,
  DEV_ORIGIN,
  isAllowedShellSenderUrl,
  PACKAGED_ORIGIN,
} from "../contracts.ts";
import type { ElectronCdpBridge } from "./cdp-bridge.ts";

/** Lets a shell window place a hosted tab's real Chromium view over its browser panel. */
export function registerBrowserViewIpc(bridge: ElectronCdpBridge): () => void {
  const origin = app.isPackaged
    ? PACKAGED_ORIGIN
    : new URL(process.env.MIRA_ELECTRON_DEV_URL?.trim() || DEV_ORIGIN).origin;
  const watched = new WeakSet<BrowserWindow>();

  const handle = async (event: IpcMainInvokeEvent, request: unknown): Promise<unknown> => {
    const frame = event.senderFrame;
    const window = BrowserWindow.fromWebContents(event.sender);
    if (
      !window ||
      !frame ||
      frame !== event.sender.mainFrame ||
      !isAllowedShellSenderUrl(frame.url, origin)
    ) {
      throw new Error("Browser view request from an untrusted sender");
    }
    if (!watched.has(window)) {
      watched.add(window);
      // The view must leave the window before it hides/closes, and the overlay
      // is destroyed once the window actually closes, reloads, or crashes.
      const hideView = () => bridge.setMountedView(null, undefined, window);
      const releaseAll = () => {
        bridge.setMountedView(null, undefined, window);
        bridge.destroyOverlay(window);
      };
      window.on("close", hideView);
      window.on("closed", () => bridge.destroyOverlay(window));
      window.webContents.on("did-navigate", releaseAll);
      window.webContents.on("render-process-gone", releaseAll);
    }
    const { type, targetId, bounds, visible } = (request ?? {}) as {
      type?: unknown;
      targetId?: unknown;
      bounds?: Record<string, unknown>;
      visible?: unknown;
    };
    if (type === "hide") return bridge.setMountedView(null, undefined, window);
    if (type === "overlay") return bridge.setOverlayVisible(window, visible === true);
    if (typeof targetId !== "string") return false;
    if (type === "capture") return bridge.captureView(targetId);
    if (type !== "show" || !bounds) return false;
    const zoom = event.sender.getZoomFactor();
    const [x, y, width, height] = [bounds.x, bounds.y, bounds.width, bounds.height].map(
      (value) => Number(value) * zoom,
    ) as [number, number, number, number];
    if (![x, y, width, height].every(Number.isFinite)) return false;
    return bridge.setMountedView(targetId, { x, y, width, height }, window, zoom);
  };

  ipcMain.handle(BROWSER_VIEW_CHANNEL, handle);
  return () => ipcMain.removeHandler(BROWSER_VIEW_CHANNEL);
}
