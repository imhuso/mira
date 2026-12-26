import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useDelayedLoading } from "../../lib/use-ui-motion.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import { CodeSkeleton } from "../ui/skeleton.tsx";

/** Written next to `index.html` by `scripts/third-party-notices.ts`; relative so it also works under `/app/`. */
const NOTICES_URL = "./THIRD_PARTY_NOTICES.txt";

export function LicensesDialog({
  open,
  onClose,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [attempt, setAttempt] = useState(0);
  const showSkeleton = useDelayedLoading(open && text === undefined && error === undefined);

  useEffect(() => {
    if (!open || text !== undefined) return;
    const controller = new AbortController();
    setError(undefined);
    void (async () => {
      try {
        const response = await fetch(NOTICES_URL, { signal: controller.signal });
        const body = await response.text();
        // Without the file, the dev server answers with the app page and `cargo` leaves it empty.
        if (!response.ok || !body || response.headers.get("content-type")?.includes("html")) {
          throw new Error(t("settings.about.licensesUnavailable"));
        }
        if (!controller.signal.aborted) setText(body);
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause);
      }
    })();
    return () => controller.abort();
  }, [open, text, attempt, t]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      ariaLabel={t("settings.about.licenses")}
      size="lg"
      layer="nested"
      className="h-[min(640px,80vh)]"
    >
      <DialogHeader
        leading={
          <span className="truncate text-[13px] font-medium text-[var(--fg)]">
            {t("settings.about.licenses")}
          </span>
        }
        onClose={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {showSkeleton ? (
          <CodeSkeleton />
        ) : text !== undefined ? (
          <pre className="whitespace-pre-wrap break-words px-4 py-3 font-mono text-[11.5px] leading-relaxed text-[var(--fg-muted)]">
            {text}
          </pre>
        ) : error !== undefined ? (
          <div role="alert" className="flex flex-col items-start gap-3 px-4 py-3">
            <p className="text-[12.5px] text-[var(--fg)]">{formatUserError(error, t)}</p>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setError(undefined);
                setAttempt((value) => value + 1);
              }}
            >
              {t("common.retry")}
            </Button>
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}
