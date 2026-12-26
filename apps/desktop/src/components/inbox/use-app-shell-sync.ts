import type { TFunction } from "i18next";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { type AppRoute, formatAppRoute, parseAppRoute } from "../../lib/app-route.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  nativeBridge,
  onNativeEvent,
  shouldReconnectOnNativeConnection,
} from "../../lib/native-bridge.ts";
import { useAttentionItems, useAttentionStore } from "../../store/attention-store.ts";
import { usePendingAsksStore } from "../../store/pending-decisions-store.ts";
import { usePluginAppsStore } from "../../store/plugin-apps-store.ts";
import { useSecretaryStore } from "../../store/secretary-store.ts";
import { isDraftSessionId } from "../../store/session/stream-reducers.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import { useSettingsStore } from "../../store/settings-store.ts";
import { toast } from "../../store/toast-store.ts";

const REVOKED_TOAST_ID = "native-token-revoked";

/**
 * App-level wiring that used to live in the separate mobile shell:
 * - deep links: initial `#/…` hash and native `navigate{route}` events open a session,
 *   the inbox, the secretary or settings; the hash then mirrors the visible session/inbox;
 * - attention inbox sync (`attention.list` + `attention.changed`) and the native badge;
 * - native `connection` (reconnect now) and `tokenRevoked` (disconnect + re-pair) events.
 * Native bridge calls are no-ops outside the iOS shell.
 */
export function useAppShellSync(): void {
  const { t } = useTranslation();
  const connectionState = useSessionStore((s) => s.connectionState);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const inboxOpen = useAttentionStore((s) => s.inboxOpen);
  const attentionLoaded = useAttentionStore((s) => s.loaded);
  const attentionCount = useAttentionItems().length;
  // A session route arriving before hydration is applied once connected.
  const pendingRouteRef = useRef<AppRoute | null>(null);

  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    const apply = (route: AppRoute) => {
      if (route.kind === "none") return;
      if (useSessionStore.getState().connectionState !== "connected") {
        pendingRouteRef.current = route;
        return;
      }
      openRoute(route, tRef.current);
    };
    apply(parseAppRoute(window.location.hash));
    const onHash = () => apply(parseAppRoute(window.location.hash));
    window.addEventListener("hashchange", onHash);
    const offNative = onNativeEvent((event) => {
      switch (event.type) {
        case "navigate":
          apply(parseAppRoute(event.route));
          break;
        case "connection":
          if (shouldReconnectOnNativeConnection(event.state)) getCoreClient().reconnectNow();
          break;
        case "tokenRevoked":
          getCoreClient().disconnect();
          toast.message(tRef.current("mobile.revokedHint"), {
            id: REVOKED_TOAST_ID,
            title: tRef.current("mobile.revokedTitle"),
            // 0 = persistent (toast.tsx skips the dismiss timer); stays until re-paired.
            durationMs: 0,
            action: {
              label: tRef.current("mobile.pairAgain"),
              onClick: () => nativeBridge.openPairing(),
            },
          });
          break;
      }
    });
    return () => {
      window.removeEventListener("hashchange", onHash);
      offNative();
    };
  }, []);

  useEffect(() => {
    if (connectionState !== "connected") return;
    const pending = pendingRouteRef.current;
    if (pending) {
      pendingRouteRef.current = null;
      openRoute(pending, tRef.current);
    }
    const offAttention = useAttentionStore.getState().sync();
    const offDecisions = usePendingAsksStore.getState().sync();
    return () => {
      offAttention();
      offDecisions();
    };
  }, [connectionState]);

  // Hash mirrors the visible view so a reload / share keeps it (replace: no history spam).
  useEffect(() => {
    const route: AppRoute = inboxOpen
      ? { kind: "inbox" }
      : activeSessionId && !isDraftSessionId(activeSessionId)
        ? { kind: "session", sessionId: activeSessionId }
        : { kind: "none" };
    const hash = formatAppRoute(route);
    if (window.location.hash === hash) return;
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${window.location.search}${hash}`,
    );
  }, [activeSessionId, inboxOpen]);

  // Badge mirrors the inbox count.
  useEffect(() => {
    if (attentionLoaded) nativeBridge.badge(attentionCount);
  }, [attentionLoaded, attentionCount]);
}

function openRoute(route: AppRoute, t: TFunction): void {
  switch (route.kind) {
    case "session":
      usePluginAppsStore.getState().closePage();
      useAttentionStore.getState().setInboxOpen(false);
      useSessionStore.getState().selectSession(route.sessionId);
      break;
    case "inbox":
      useAttentionStore.getState().setInboxOpen(true);
      break;
    case "secretary":
      usePluginAppsStore.getState().closePage();
      useAttentionStore.getState().setInboxOpen(false);
      void useSecretaryStore
        .getState()
        .fetchStatus()
        .then((enabled) => {
          if (!enabled) {
            toast.message(t("secretary.unavailable"), { id: "secretary-unavailable" });
            return null;
          }
          return useSecretaryStore.getState().openSecretarySession();
        })
        .then((sid) => {
          if (sid) useSessionStore.getState().selectSession(sid);
        })
        .catch((err: unknown) => {
          toast.error(formatUserError(err));
        });
      break;
    case "control":
      useSettingsStore.getState().openSettings("general");
      break;
    case "none":
      break;
  }
}
