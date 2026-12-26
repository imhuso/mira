import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
  BROWSER_OVERLAY_WINDOW_NAME,
  BROWSER_VIEW_CHANNEL,
  BROWSER_VIEW_EVENT_CHANNEL,
  IPC_EVENT_CHANNEL,
  IPC_INVOKE_CHANNEL,
  isAllowedCommand,
  isAllowedEvent,
  type MiraShellApi,
} from "./contracts.ts";

type EventListener = (payload: unknown) => void;

const listenersByEvent = new Map<string, Set<EventListener>>();

ipcRenderer.on(IPC_EVENT_CHANNEL, (_ipcEvent, message: unknown) => {
  if (!message || typeof message !== "object") {
    return;
  }
  const { event, payload } = message as { event?: unknown; payload?: unknown };
  if (!isAllowedEvent(event)) {
    return;
  }
  const handlers = listenersByEvent.get(event);
  if (!handlers || handlers.size === 0) {
    return;
  }
  for (const handler of [...handlers]) {
    try {
      handler(payload);
    } catch {
      // Isolate individual renderer listener failures.
    }
  }
});

const miraShell: MiraShellApi = {
  kind: "electron",
  overlayWindowName: BROWSER_OVERLAY_WINDOW_NAME,
  browserView(request) {
    return ipcRenderer.invoke(BROWSER_VIEW_CHANNEL, request);
  },
  onBrowserViewEvent(handler) {
    const listener = (_ipcEvent: unknown, event: unknown) => handler(event);
    ipcRenderer.on(BROWSER_VIEW_EVENT_CHANNEL, listener);
    return () => {
      ipcRenderer.removeListener(BROWSER_VIEW_EVENT_CHANNEL, listener);
    };
  },
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
    if (!isAllowedCommand(command)) {
      return Promise.reject(new Error(`Disallowed shell command: ${String(command)}`));
    }
    if (args !== undefined) {
      return ipcRenderer.invoke(IPC_INVOKE_CHANNEL, command, args);
    }
    return ipcRenderer.invoke(IPC_INVOKE_CHANNEL, command);
  },
  listen(event: string, handler: EventListener): () => void {
    if (!isAllowedEvent(event)) {
      throw new Error(`Disallowed shell event: ${String(event)}`);
    }
    let set = listenersByEvent.get(event);
    if (!set) {
      set = new Set();
      listenersByEvent.set(event, set);
    }
    set.add(handler);
    return () => {
      const current = listenersByEvent.get(event);
      if (!current) {
        return;
      }
      current.delete(handler);
      if (current.size === 0) {
        listenersByEvent.delete(event);
      }
    };
  },
  pathForFile(file: File): string {
    return webUtils.getPathForFile(file);
  },
};

contextBridge.exposeInMainWorld("miraShell", miraShell);
