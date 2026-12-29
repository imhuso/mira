import type { SessionInterruptedBy } from "@mira/ui-api";
import type { TFunction } from "i18next";

/** Names the source only when something other than the user stopped the session. */
export function stoppedLabel(by: SessionInterruptedBy | undefined, t: TFunction): string {
  if (!by || by.kind === "user") return t("stream.stopped");
  const name = by.label ?? t(`stream.stoppedBySource.${by.kind}`);
  return by.reason
    ? t("stream.stoppedByReason", { name, reason: by.reason })
    : t("stream.stoppedBy", { name });
}
