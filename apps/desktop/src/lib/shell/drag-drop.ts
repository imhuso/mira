import type {
  DragDropPayload,
  DragDropPosition,
  MiraElectronShell,
  ShellEventHandler,
  UnlistenFn,
} from "./types.ts";

function hasFiles(event: DragEvent): boolean {
  const dt = event.dataTransfer;
  if (!dt) return false;
  if (dt.types && Array.from(dt.types).includes("Files")) {
    return true;
  }
  return Boolean(dt.files && dt.files.length > 0);
}

function getPhysicalPosition(event: DragEvent): DragDropPosition {
  const rawScale =
    typeof window !== "undefined" ? window.devicePixelRatio : 1;
  const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
  return {
    x: event.clientX * scale,
    y: event.clientY * scale,
  };
}

function extractFilePaths(
  event: DragEvent,
  shell: MiraElectronShell,
): string[] {
  const files = event.dataTransfer?.files;
  if (!files || files.length === 0) return [];
  const paths: string[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (!file) continue;
    try {
      const filePath = shell.pathForFile(file);
      if (typeof filePath === "string" && filePath.length > 0) {
        paths.push(filePath);
      }
    } catch {
      // Ignore synthetic or non-filesystem entries that cannot be resolved.
    }
  }
  return paths;
}

/**
 * Translates Electron DOM file drag-and-drop events into the Tauri
 * `onDragDropEvent` shape (`enter` / `over` / `drop` / `leave` with physical
 * pixel positions). Non-file drags are left completely untouched so internal
 * dragging and text editing continue to work normally.
 */
export function subscribeElectronDragDrop(
  shell: MiraElectronShell,
  handler: ShellEventHandler<DragDropPayload>,
): UnlistenFn {
  if (typeof window === "undefined") {
    return () => {};
  }

  let disposed = false;
  let active = false;
  let depth = 0;

  const emit = (payload: DragDropPayload) => {
    if (!disposed) {
      handler({ payload });
    }
  };

  const resetAndLeave = () => {
    depth = 0;
    if (active) {
      active = false;
      emit({ type: "leave" });
    }
  };

  const onDragEnter = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth += 1;
    if (!active) {
      active = true;
      emit({
        type: "enter",
        paths: extractFilePaths(event, shell),
        position: getPhysicalPosition(event),
      });
    }
  };

  const onDragOver = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      try {
        event.dataTransfer.dropEffect = "copy";
      } catch {
        // Read-only dataTransfer in synthetic events.
      }
    }
    if (!active) {
      active = true;
      depth = Math.max(depth, 1);
    }
    emit({
      type: "over",
      position: getPhysicalPosition(event),
    });
  };

  const onDragLeave = () => {
    if (!active) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) {
      active = false;
      emit({ type: "leave" });
    }
  };

  const onDrop = (event: DragEvent) => {
    if (!hasFiles(event)) {
      if (active) {
        resetAndLeave();
      }
      return;
    }
    event.preventDefault();
    const paths = extractFilePaths(event, shell);
    depth = 0;
    active = false;
    emit({
      type: "drop",
      paths,
      position: getPhysicalPosition(event),
    });
  };

  const onDragEnd = () => {
    resetAndLeave();
  };

  window.addEventListener("dragenter", onDragEnter);
  window.addEventListener("dragover", onDragOver);
  window.addEventListener("dragleave", onDragLeave);
  window.addEventListener("drop", onDrop);
  window.addEventListener("dragend", onDragEnd);

  return () => {
    if (disposed) return;
    disposed = true;
    active = false;
    depth = 0;
    window.removeEventListener("dragenter", onDragEnter);
    window.removeEventListener("dragover", onDragOver);
    window.removeEventListener("dragleave", onDragLeave);
    window.removeEventListener("drop", onDrop);
    window.removeEventListener("dragend", onDragEnd);
  };
}
