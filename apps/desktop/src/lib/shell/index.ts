import { subscribeElectronDragDrop } from "./drag-drop.ts";
import { ensureElectronDragRegions } from "./drag-region.ts";
import type {
  DragDropEvent,
  DragDropPayload,
  DragDropPosition,
  MiraElectronShell,
  ShellEvent,
  ShellEventHandler,
  ShellKind,
  UnlistenFn,
} from "./types.ts";

export { ensureElectronDragRegions };
export type {
  DragDropEvent,
  DragDropPayload,
  DragDropPosition,
  MiraElectronShell,
  ShellEvent,
  ShellEventHandler,
  ShellKind,
  UnlistenFn,
};

function getElectronShell(): MiraElectronShell | null {
  if (typeof window === "undefined") return null;
  const candidate = window.miraShell;
  return candidate && candidate.kind === "electron" ? candidate : null;
}

/** The Electron bridge for the native browser view; null in every other shell. */
export function getBrowserViewHost(): Pick<
  MiraElectronShell,
  "browserView" | "onBrowserViewEvent" | "overlayWindowName"
> | null {
  const shell = getElectronShell();
  return shell && typeof shell.browserView === "function" ? shell : null;
}

export function getShellKind(): ShellKind {
  if (typeof window === "undefined") return "web";
  if (getElectronShell()) return "electron";
  if ("__TAURI_INTERNALS__" in window) return "tauri";
  return "web";
}

export function isDesktopShell(): boolean {
  return getShellKind() !== "web";
}

/**
 * Installs shell-specific document integrations once at renderer bootstrap.
 * In Electron this enables CSS window dragging for `data-tauri-drag-region`.
 */
export function initDesktopShell(): void {
  if (getShellKind() === "electron") {
    ensureElectronDragRegions();
  }
}

export async function invoke<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const kind = getShellKind();
  if (kind === "electron") {
    const shell = getElectronShell()!;
    return (
      args === undefined ? shell.invoke(command) : shell.invoke(command, args)
    ) as Promise<T>;
  }
  if (kind === "tauri") {
    const mod = await import("@tauri-apps/api/core");
    return mod.invoke<T>(command, args);
  }
  throw new Error(
    `Desktop shell command "${command}" is unavailable in the web shell`,
  );
}

export function listen<T = unknown>(
  event: string,
  handler: ShellEventHandler<T>,
): Promise<UnlistenFn> {
  const kind = getShellKind();
  if (kind === "electron") {
    const shell = getElectronShell()!;
    let disposed = false;
    const rawUnlisten = shell.listen(event, (payload) => {
      if (!disposed) {
        handler({ payload: payload as T });
      }
    });
    return Promise.resolve(() => {
      if (disposed) return;
      disposed = true;
      rawUnlisten();
    });
  }
  if (kind === "tauri") {
    return import("@tauri-apps/api/event").then((mod) =>
      mod.listen<T>(event, (ev) => {
        handler({ payload: ev.payload });
      }),
    );
  }
  return Promise.resolve(() => {});
}

export function onDragDrop(
  handler: ShellEventHandler<DragDropPayload>,
): Promise<UnlistenFn> {
  const kind = getShellKind();
  if (kind === "electron") {
    const shell = getElectronShell()!;
    return Promise.resolve(subscribeElectronDragDrop(shell, handler));
  }
  if (kind === "tauri") {
    return import("@tauri-apps/api/webview").then((mod) =>
      mod.getCurrentWebview().onDragDropEvent((ev) => {
        handler({ payload: ev.payload });
      }),
    );
  }
  return Promise.resolve(() => {});
}
