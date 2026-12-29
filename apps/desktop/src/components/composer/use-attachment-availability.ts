import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { resolveAttachmentPaths } from "../../lib/attachment-client.ts";
import { readDraft, updateDraft } from "../../lib/composer-drafts.ts";

/**
 * Kept attachments only point at files, which may have moved since. Marks the
 * missing ones when a draft comes into view, so they are neither sent nor lost.
 */
export function useAttachmentAvailability(
  scope: string,
  cwd: string,
  connected: boolean,
): void {
  const { t } = useTranslation();
  useEffect(() => {
    if (!connected) return;
    const paths = readDraft(scope)
      .attachments.filter((item) => item.status !== "saving" && item.path)
      .map((item) => item.path!);
    if (paths.length === 0) return;
    void resolveAttachmentPaths(paths, cwd).then(
      (items) => {
        const exists = new Map(items.map((item) => [item.raw, item.exists]));
        updateDraft(scope, "attachments", (prev) => {
          let changed = false;
          const next = prev.map((item) => {
            const found = item.path ? exists.get(item.path) : undefined;
            if (found === undefined || found === (item.status === "ready")) return item;
            changed = true;
            const { error: _error, ...rest } = item;
            return found
              ? { ...rest, status: "ready" as const }
              : { ...rest, status: "error" as const, error: t("attachments.unavailable") };
          });
          return changed ? next : prev;
        });
      },
      () => {
        // Unknown is not missing: leave them as they are.
      },
    );
  }, [scope, cwd, connected, t]);
}
