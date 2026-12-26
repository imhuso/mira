import { type RefObject, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isRemoteShell } from "../../lib/core-client.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useCommandAllowed } from "../../lib/use-command-allowed.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogHeader } from "../ui/dialog.tsx";
import type { PrivacyPreview, PrivacyStatus } from "./privacy-policy.ts";

const PLACEHOLDER = /(\{\{[A-Z][A-Z0-9_]*_[0-9a-z]+\}\})/;

interface Props {
  readonly status: PrivacyStatus;
  readonly kindLabels: ReadonlyMap<string, string>;
}

/** "Test masking": a dry run in a dialog. Input and result are dropped on close. */
export function PrivacyPreviewButton({ status, kindLabels }: Props) {
  const { t } = useTranslation();
  const allowed = useCommandAllowed("privacy.preview") && !isRemoteShell();
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  if (!allowed) return null;

  const title = t("settings.privacy.preview.title");
  return (
    <>
      <Button
        data-setting-id="privacy.preview"
        variant="secondary"
        size="sm"
        className="touch-target"
        onClick={() => setOpen(true)}
      >
        {title}
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        ariaLabel={title}
        className="h-[min(70vh,460px)]"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
      >
        <DialogHeader
          leading={
            <span className="truncate text-[13px] font-medium text-[var(--fg)]">{title}</span>
          }
          onClose={() => setOpen(false)}
        />
        <PreviewBody status={status} kindLabels={kindLabels} inputRef={inputRef} />
      </Dialog>
    </>
  );
}

function PreviewBody({
  status,
  kindLabels,
  inputRef,
}: Props & { readonly inputRef: RefObject<HTMLTextAreaElement | null> }) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  // Kept with the input it answers, so an edited text never shows a stale result.
  const [outcome, setOutcome] = useState<
    { readonly text: string } & ({ readonly result: PrivacyPreview } | { readonly error: string })
  >();
  const current = outcome?.text === text ? outcome : undefined;

  const run = async () => {
    if (!text.trim()) return;
    try {
      const result = await getCoreClient().query({ name: "privacy.preview", params: { text } });
      setOutcome({ text, result: result as PrivacyPreview });
    } catch (err) {
      setOutcome({ text, error: formatUserError(err, t) });
    }
  };

  // One line per kind and action; matched substrings are never repeated here.
  const describe = (result: PrivacyPreview) => {
    const hits = new Map<string, number>();
    for (const hit of result.hits) {
      const key = `${kindLabels.get(hit.kind) ?? hit.kind} · ${t(`settings.privacy.actions.${hit.action}`)}`;
      hits.set(key, (hits.get(key) ?? 0) + 1);
    }
    return [...hits].map(([label, count]) => `${label} × ${count}`);
  };

  const offCategories = () => {
    if (!status.enabled) return [t("settings.privacy.enabled")];
    const off: string[] = [];
    if (!status.secrets) off.push(t("settings.privacy.secrets"));
    if (!status.personal) off.push(t("settings.privacy.personal"));
    for (const kind of status.kinds) {
      const categoryOn = kind.category === "secret" ? status.secrets : status.personal;
      if (categoryOn && kind.action === "off") off.push(kindLabels.get(kind.kind) ?? kind.kind);
    }
    return off;
  };

  const renderResult = (result: PrivacyPreview) => {
    const hits = describe(result);
    const off = hits.length === 0 ? offCategories() : [];
    return (
      <>
        <div className="text-[11.5px] text-[var(--fg-subtle)]">
          {t("settings.privacy.preview.received")}
        </div>
        <pre className="whitespace-pre-wrap break-all font-mono text-[12px] text-[var(--fg)]">
          {/* Splitting on a capture group puts the placeholders at odd indexes. */}
          {result.masked.split(PLACEHOLDER).map((part, index) =>
            index % 2 === 1 ? (
              <mark key={index} className="rounded-[4px] bg-[var(--accent-soft)] text-[var(--fg)]">
                {part}
              </mark>
            ) : (
              part
            ),
          )}
        </pre>
        {hits.length > 0 ? (
          <ul className="text-[11.5px] text-[var(--fg-muted)]">
            {hits.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        ) : (
          <div className="text-[11.5px] text-[var(--fg-muted)]">
            <p>{t("settings.privacy.preview.noHits")}</p>
            {off.length > 0 && (
              <p>
                {t("settings.privacy.preview.off", {
                  names: off.join(t("settings.privacy.preview.separator")),
                })}
              </p>
            )}
          </div>
        )}
      </>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-4">
      <textarea
        ref={inputRef}
        rows={5}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          void run();
        }}
        aria-label={t("settings.privacy.preview.input")}
        placeholder={t("settings.privacy.preview.input")}
        spellCheck={false}
        className="ui-input w-full shrink-0 resize-none rounded-[7.5px] text-[12.5px] text-[var(--fg)]"
      />
      <div className="flex shrink-0 justify-between gap-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setText(t("settings.privacy.preview.sample"))}
        >
          {t("settings.privacy.preview.fill")}
        </Button>
        <Button variant="primary" size="sm" disabled={!text.trim()} onClick={() => void run()}>
          {t("settings.privacy.preview.run")}
        </Button>
      </div>
      <div role="status" className="min-h-0 flex-1 space-y-1.5 overflow-y-auto">
        {!current && (
          <div className="flex h-full items-center justify-center px-6 text-center text-[12px] text-[var(--fg-subtle)]">
            {t("settings.privacy.preview.empty")}
          </div>
        )}
        {current &&
          ("result" in current ? (
            renderResult(current.result)
          ) : (
            <div className="text-[12px] text-[var(--danger)]">{current.error}</div>
          ))}
      </div>
    </div>
  );
}
