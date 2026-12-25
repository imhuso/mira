import type { PluginNotificationPayload } from "@mira/ui-api";
import { i18n } from "../i18n/index.ts";
import { formatUserError } from "./humanize-error.ts";

/**
 * Coded notices (`PluginNotificationPayload.code`) are rendered from i18n keys under
 * `notices.<code>` (`.title` / `.message`) with `params` interpolation. Producers keep
 * `title` / `message` as the external-channel fallback; uncoded or unknown codes pass
 * through unchanged.
 */
export function localizeNotice(notice: PluginNotificationPayload): PluginNotificationPayload {
  if (!notice.code) return notice;
  const base = `notices.${notice.code}`;
  if (!i18n.exists(`${base}.message`)) return notice;
  const rawParams = notice.params ?? {};
  const params: Record<string, string | number> = { ...rawParams };
  if (typeof params.error === "string" && params.error.trim().length > 0) {
    params.error = formatUserError(params.error);
  }
  return {
    ...notice,
    title: i18n.exists(`${base}.title`) ? i18n.t(`${base}.title`, params) : notice.title,
    message: i18n.t(`${base}.message`, params),
  };
}
