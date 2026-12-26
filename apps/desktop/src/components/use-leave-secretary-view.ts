import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useSecretaryStore } from "../store/secretary-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import { toast } from "../store/toast-store.ts";

/** A restored, linked or still-open secretary view is left once the plugin is off. */
export function useLeaveSecretaryView(isSecretarySession: boolean): void {
  const { t } = useTranslation();
  const enabled = useSecretaryStore((s) => s.enabled);
  useEffect(() => {
    if (!isSecretarySession || enabled !== false) return;
    useSessionStore.getState().startNewThread();
    toast.message(t("secretary.unavailable"), { id: "secretary-unavailable" });
  }, [isSecretarySession, enabled, t]);
}
