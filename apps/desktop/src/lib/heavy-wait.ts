import type { TFunction } from "i18next";
import type { HeavyTaskWaitInfo } from "@mira/tool-api";

export type { HeavyTaskHolder, HeavyTaskWaitInfo } from "@mira/tool-api";

/** The wait of a tool call that is still queued for a heavy-task slot, if any. */
export function activeHeavyWait(tool: {
  readonly status: string;
  readonly progress?: { readonly kind: string } | undefined;
}): HeavyTaskWaitInfo | undefined {
  if (tool.status !== "running" || tool.progress?.kind !== "waiting") return undefined;
  return (tool.progress as { readonly wait?: HeavyTaskWaitInfo | null }).wait ?? undefined;
}

export function formatHeavyWaitAhead(t: TFunction, wait: HeavyTaskWaitInfo): string {
  return wait.ahead === 0 ? t("agentQueue.next") : t("agentQueue.ahead", { count: wait.ahead });
}

/** One-line form used on activity lines: state plus position in the queue. */
export function formatHeavyWait(t: TFunction, wait: HeavyTaskWaitInfo): string {
  return `${t("heavyWait.title")} · ${formatHeavyWaitAhead(t, wait)}`;
}
