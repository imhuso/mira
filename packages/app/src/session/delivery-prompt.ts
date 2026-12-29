import type {
  SessionDeliveryState,
  SessionDeliveryStatus,
  UiLanguage,
} from "@mira/ui-api";
import {
  createCoreTranslator,
  type CoreTranslationKey,
} from "../i18n/index.ts";

const STEP_KEYS: Readonly<Partial<Record<SessionDeliveryState, CoreTranslationKey>>> = {
  uncommitted: "delivery.stepUncommitted",
  unpushed: "delivery.stepUnpushed",
  no_pr: "delivery.stepNoPr",
  pr_open: "delivery.stepPrOpen",
  unknown: "delivery.stepUnknown",
};

/** Message sent on the user's behalf to finish delivery; follows the interface language. */
export function buildDeliveryContinuePrompt(
  delivery: SessionDeliveryStatus,
  language: UiLanguage,
): string {
  const t = createCoreTranslator(language);
  const lines = [t("delivery.notFinished")];
  if (delivery.branch) {
    lines.push(t("delivery.branch", { branch: delivery.branch }));
  }
  if (delivery.path) {
    lines.push(t("delivery.path", { path: delivery.path }));
  }
  if (delivery.pr) {
    lines.push(`PR: #${delivery.pr.number} (${delivery.pr.state})`);
  }
  if (delivery.unpushedCommits) {
    lines.push(t("delivery.unpushedCommits", { count: delivery.unpushedCommits }));
  }
  if (delivery.uncommittedFiles?.length) {
    const files = delivery.uncommittedFiles.join(", ");
    lines.push(t("delivery.uncommittedFiles", { files }));
  }
  // `reason` is English-only Core text; the other states are fully covered by the facts above.
  const detail = delivery.error ?? delivery.reason;
  if (delivery.state === "unknown" && detail) {
    lines.push(t("delivery.checkResult", { detail }));
  }
  const stepKey = STEP_KEYS[delivery.state];
  if (stepKey) lines.push(t(stepKey));
  lines.push(t("delivery.finishRemaining"));
  return lines.join("\n");
}
