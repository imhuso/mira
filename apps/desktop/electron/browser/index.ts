import type { BrowserWindow } from "electron";
import { type BrowserHostContext, ElectronBrowserHostClient } from "./host-client.ts";
import { registerBrowserViewIpc } from "./view-ipc.ts";

export {
  type BrowserViewBounds,
  type CdpBridgeEvent,
  ElectronCdpBridge,
  isTransparentOverlaySupported,
  validatePersistentKey,
} from "./cdp-bridge.ts";
export {
  BROWSER_HOST_PROTOCOL_VERSION,
  BROWSER_HOST_WS_PATH,
  type BrowserHostContext,
  type BrowserHostCoreInfo,
  deriveBrowserHostWsUrl,
  ElectronBrowserHostClient,
} from "./host-client.ts";

export interface BrowserHostHandle {
  stop(): Promise<void>;
  disposeIpc(): void;
  attachOverlayWindow(owner: BrowserWindow, overlay: BrowserWindow): boolean;
  isOverlayWindow(window: BrowserWindow): boolean;
}

/**
 * Registers the Electron embedded browser host with the shell main process.
 * Connects out to Core's token-authenticated `/browser-host` WebSocket once Core
 * is ready and bridges `WebContentsView` + `webContents.debugger` to Core's CDP client.
 */
export function registerBrowserHost(ctx: BrowserHostContext): BrowserHostHandle {
  const client = new ElectronBrowserHostClient(ctx);
  const disposeViewIpc = registerBrowserViewIpc(client.bridge);
  return {
    stop: () => client.stop(),
    disposeIpc: disposeViewIpc,
    attachOverlayWindow: (owner, overlay) => client.bridge.attachOverlayWindow(owner, overlay),
    isOverlayWindow: (window) => client.bridge.isOverlayWindow(window),
  };
}
