import { i18n } from "../i18n/index.ts";
import { useSessionStore } from "../store/session-store.ts";
import type { SessionSummary } from "../store/session/types.ts";
import { toast } from "../store/toast-store.ts";
import { inheritThreadSettings, type ThreadSettings } from "./thread-settings.ts";

/** Settings a new thread takes over from `session`, telling the user what fell back to the default. */
export function takeOverThreadSettings(session: SessionSummary): ThreadSettings {
  const state = useSessionStore.getState();
  const settings = inheritThreadSettings(session, {
    models: state.modelEntries,
    // A new thread runs on the current runtime, so its modes are the ones that count.
    permissionModes: state.capabilities?.permissionModes,
  });
  if (settings.unavailable.length > 0) {
    toast.warning(
      i18n.t("newThread.unavailable", {
        settings: settings.unavailable
          .map((key) => i18n.t(`newThread.setting.${key}`))
          .join(i18n.t("newThread.settingSeparator")),
      }),
    );
  }
  return settings;
}
