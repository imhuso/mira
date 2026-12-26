export type ShellKind = "electron" | "tauri" | "web";

export type UnlistenFn = () => void;

export interface ShellEvent<T = unknown> {
  readonly payload: T;
}

export type ShellEventHandler<T = unknown> = (event: ShellEvent<T>) => void;

export interface DragDropPosition {
  readonly x: number;
  readonly y: number;
}

export type DragDropPayload =
  | {
      readonly type: "enter";
      readonly paths: string[];
      readonly position: DragDropPosition;
    }
  | {
      readonly type: "over";
      readonly position: DragDropPosition;
    }
  | {
      readonly type: "drop";
      readonly paths: string[];
      readonly position: DragDropPosition;
    }
  | {
      readonly type: "leave";
    };

export type DragDropEvent = ShellEvent<DragDropPayload>;

export interface ViewRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Electron only: place, hide, snapshot the real page, or toggle its overlay window. */
export type BrowserViewRequest =
  | { readonly type: "show"; readonly targetId: string; readonly bounds: ViewRect }
  | { readonly type: "hide" }
  | { readonly type: "capture"; readonly targetId: string }
  | { readonly type: "overlay"; readonly visible: boolean };

export type BrowserViewEvent =
  | { readonly type: "input"; readonly targetId: string }
  | { readonly type: "context-menu"; readonly targetId: string; readonly x: number; readonly y: number };

export interface MiraElectronShell {
  readonly kind: "electron";
  readonly overlayWindowName?: string;
  browserView(request: BrowserViewRequest): Promise<unknown>;
  onBrowserViewEvent(handler: (event: BrowserViewEvent) => void): () => void;
  invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
  listen(event: string, handler: (payload: unknown) => void): () => void;
  pathForFile(file: File): string;
}

declare global {
  interface Window {
    miraShell?: MiraElectronShell;
    __TAURI_INTERNALS__?: unknown;
  }
}
