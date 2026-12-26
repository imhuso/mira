import type {
  OpenInExecuteResult,
  OpenInTargetInfo,
  OpenInTargetsResult,
} from "@mira/ui-api";
import { create } from "zustand";
import { i18n } from "../i18n/index.ts";
import { isMacPlatform } from "../lib/keybindings.ts";
import { revealInFileManager } from "../lib/project-actions.ts";
import { getCoreClient, useSessionStore } from "./session-store.ts";
import { toast } from "./toast-store.ts";

function isFixtureMode(): boolean {
  return (
    import.meta.env.DEV &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("fixture") === "demo"
  );
}

/** Same id and label as Core's built-in file manager on each platform. */
export function fallbackFileManager(
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
  mac = isMacPlatform(),
): OpenInTargetInfo {
  const [id, label] = mac
    ? (["finder", "Finder"] as const)
    : /^win/i.test(platform)
      ? (["explorer", "File Explorer"] as const)
      : (["files", "Files"] as const);
  return { id, label, category: "file-manager", builtinKey: id };
}

const FILE_MANAGER = fallbackFileManager();

const FALLBACK_TARGETS: readonly OpenInTargetInfo[] = [
  FILE_MANAGER,
  {
    id: "terminal",
    label: "Terminal",
    category: "terminal",
    builtinKey: "terminal",
  },
];

const FIXTURE_TARGETS: readonly OpenInTargetInfo[] = [
  {
    id: "cursor",
    label: "Cursor",
    category: "editor",
    supportsFileLine: true,
  },
  {
    id: "vscode",
    label: "VS Code",
    category: "editor",
    supportsFileLine: true,
  },
  {
    id: "ghostty",
    label: "Ghostty",
    category: "terminal",
  },
  {
    id: "terminal",
    label: "Terminal",
    category: "terminal",
    builtinKey: "terminal",
  },
  {
    id: "finder",
    label: "Finder",
    category: "file-manager",
    builtinKey: "finder",
  },
  {
    id: "github-desktop",
    label: "GitHub Desktop",
    category: "git",
  },
];

export interface OpenInPathOptions {
  readonly appId?: string;
  readonly line?: number;
  readonly reveal?: boolean;
  readonly setDefault?: boolean;
}

interface OpenInState {
  readonly targets: readonly OpenInTargetInfo[];
  readonly defaultAppId: string;
  readonly configuredAppId: string | null;
  readonly loaded: boolean;
  readonly loading: boolean;
  refresh: (force?: boolean) => Promise<void>;
  openPath: (targetPath: string, options?: OpenInPathOptions) => Promise<boolean>;
  setDefaultApp: (appId: string | null) => Promise<void>;
  subscribeCoreEvents: () => () => void;
}

let inflightRefresh: Promise<void> | null = null;

export const useOpenInStore = create<OpenInState>((set, get) => ({
  targets: isFixtureMode() ? FIXTURE_TARGETS : FALLBACK_TARGETS,
  defaultAppId: isFixtureMode() ? "cursor" : FILE_MANAGER.id,
  configuredAppId: null,
  loaded: isFixtureMode(),
  loading: false,

  async refresh(force = false) {
    if (isFixtureMode()) {
      set({
        targets: FIXTURE_TARGETS,
        defaultAppId: get().configuredAppId ?? "cursor",
        loaded: true,
        loading: false,
      });
      return;
    }

    if (useSessionStore.getState().connectionState !== "connected") {
      return;
    }

    if (!force && inflightRefresh) {
      return inflightRefresh;
    }

    set({ loading: true });
    const run = (async () => {
      try {
        const res = await getCoreClient().query<
          { refresh?: boolean },
          OpenInTargetsResult
        >({
          name: "workspace.openTargets",
          params: force ? { refresh: true } : {},
        });
        set({
          targets: res.targets.length > 0 ? res.targets : FALLBACK_TARGETS,
          defaultAppId: res.defaultAppId || FILE_MANAGER.id,
          configuredAppId: res.configuredAppId ?? null,
          loaded: true,
          loading: false,
        });
      } catch {
        set({ loading: false });
      } finally {
        inflightRefresh = null;
      }
    })();

    inflightRefresh = run;
    return run;
  },

  async openPath(targetPath, options) {
    const trimmed = targetPath.trim();
    if (!trimmed) return false;

    const appId = options?.appId ?? get().defaultAppId;
    if (isFixtureMode()) {
      if (options?.setDefault && options.appId) {
        set({
          defaultAppId: options.appId,
          configuredAppId: options.appId,
        });
      }
      return true;
    }

    if (useSessionStore.getState().connectionState !== "connected") {
      if (appId === FILE_MANAGER.id || options?.reveal) {
        await revealInFileManager(trimmed);
        return true;
      }
      return false;
    }

    if (options?.setDefault && options.appId) {
      set({
        defaultAppId: options.appId,
        configuredAppId: options.appId,
      });
    }

    try {
      const res = await getCoreClient().dispatch<
        {
          path: string;
          app?: string;
          line?: number;
          reveal?: boolean;
          setDefault?: boolean;
        },
        OpenInExecuteResult
      >({
        name: "workspace.open",
        payload: {
          path: trimmed,
          ...(appId ? { app: appId } : {}),
          ...(options?.line !== undefined ? { line: options.line } : {}),
          ...(options?.reveal ? { reveal: true } : {}),
          ...(options?.setDefault ? { setDefault: true } : {}),
        },
      });
      if (options?.setDefault && res.appId) {
        set({
          defaultAppId: res.appId,
          configuredAppId: res.appId,
        });
      }
      return true;
    } catch (err) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : i18n.t("openIn.openFailed");
      toast.error(msg);
      void get().refresh(true);
      return false;
    }
  },

  async setDefaultApp(appId) {
    const normalized = appId?.trim() || null;
    if (isFixtureMode()) {
      set({
        configuredAppId: normalized,
        defaultAppId: normalized ?? "cursor",
      });
      return;
    }
    if (useSessionStore.getState().connectionState !== "connected") {
      return;
    }
    try {
      const res = await getCoreClient().dispatch<
        { app?: string; reset?: boolean },
        { ok: true; configuredAppId?: string; defaultAppId: string }
      >({
        name: "workspace.setDefaultOpenApp",
        payload: normalized ? { app: normalized } : { reset: true },
      });
      set({
        configuredAppId: res.configuredAppId ?? null,
        defaultAppId: res.defaultAppId,
      });
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : i18n.t("openIn.openFailed"),
      );
    }
  },

  subscribeCoreEvents() {
    if (isFixtureMode()) return () => {};
    return getCoreClient().subscribe("config.updated", (ev) => {
      const payload = ev?.payload as
        | {
            key?: string;
            value?: unknown;
            defaultAppId?: unknown;
          }
        | undefined;
      if (payload?.key === "openIn.defaultApp") {
        const nextConfigured =
          typeof payload.value === "string" && payload.value.trim()
            ? payload.value.trim()
            : null;
        const nextDefault =
          typeof payload.defaultAppId === "string" && payload.defaultAppId.trim()
            ? payload.defaultAppId.trim()
            : undefined;
        if (nextDefault) {
          set({
            configuredAppId: nextConfigured,
            defaultAppId: nextDefault,
          });
        } else {
          void get().refresh(false);
        }
      }
    });
  },
}));
