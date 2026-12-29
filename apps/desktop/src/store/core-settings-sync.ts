/**
 * Wires every desktop preference bridge (settings, project sort order, model
 * stars, reasoning levels) through one {@link createCoreSettingsWriter}.
 * A rejected write rolls the local stores back to Core's values and
 * shows a humanized error; offline writes are replayed by `flushPending()`
 * before Core values are hydrated on (re)connect.
 */
import type { CoreWsClient } from "../lib/core-client.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { i18n } from "../i18n/index.ts";
import {
  createCoreSettingsWriter,
  type CoreSettingsWriter,
} from "./core-settings-writer.ts";
import type { CoreSettingsBridgePayload } from "./settings-store.ts";
import { syncCoreSettingsFromCore } from "./session/hydration.ts";
import type { SessionStoreState } from "./session/types.ts";
import { toast } from "./toast-store.ts";
import type { TopbarLayout } from "./topbar-store.ts";

type SyncClient = Pick<CoreWsClient, "query" | "dispatch">;

export interface CoreSettingsSyncDeps {
  readonly client: SyncClient;
  readonly set: (partial: Partial<SessionStoreState>) => void;
  readonly isConnected: () => boolean;
}

export interface CoreSettingsSync {
  readonly writer: CoreSettingsWriter;
  setConfig(key: string, value: unknown): void;
  onSettingsPatch(patch: CoreSettingsBridgePayload): void;
  onProjectSortOrder(sortOrder: string): void;
  onTopbar(layout: TopbarLayout | null): void;
  onStars(stars: readonly string[]): void;
  onReasoning(modelRef: string, level: string): void;
}

const SETTINGS_KEYS = [
  "theme",
  "colorTheme",
  "language",
  "fontSize",
  "autoScroll",
  "fontFamily",
  "codeFontFamily",
  "showTurnMetrics",
  "compactStream",
  "secretaryWidth",
  "defaultCwd",
  "systemPrompt",
  "defaultModel",
] as const satisfies readonly (keyof CoreSettingsBridgePayload)[];

export function createCoreSettingsSync(
  deps: CoreSettingsSyncDeps,
): CoreSettingsSync {
  const { client, set } = deps;
  const writer = createCoreSettingsWriter({
    dispatch: (command) => client.dispatch(command),
    isConnected: deps.isConnected,
    onRejected: (err) => {
      // Core stays the source of truth: restore its values locally.
      void syncCoreSettingsFromCore(client, set, {
        migrateLegacy: false,
      }).catch(() => {
        // Rollback is best effort; the next (re)connect hydrates again.
      });
      toast.error(formatUserError(err), {
        id: "settings-sync-rejected",
        title: i18n.t("settingsSync.restoredTitle"),
      });
    },
  });

  const setConfig = (key: string, value: unknown): void => {
    void writer.write(`config:${key}`, {
      name: "config.set",
      payload: { key, value },
    });
  };

  return {
    writer,
    setConfig,
    onSettingsPatch(patch) {
      for (const key of SETTINGS_KEYS) {
        const value = patch[key];
        if (value === undefined) continue;
        if (key === "defaultCwd") {
          const trimmed = String(value).trim();
          setConfig(key, trimmed === "." ? "" : trimmed);
        } else {
          setConfig(key, value);
        }
      }
    },
    onProjectSortOrder(sortOrder) {
      setConfig("projectSortOrder", sortOrder);
    },
    onTopbar(layout) {
      setConfig("topbar", layout);
    },
    onStars(stars) {
      setConfig("stars", [...stars]);
    },
    onReasoning(modelRef, level) {
      void writer.write(`reasoning:${modelRef}`, {
        name: "model.reasoning.set",
        payload: { model: modelRef, level },
      });
    },
  };
}
