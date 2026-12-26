import { copyText } from "../../lib/clipboard.ts";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IconButton } from "../ui/icon-button.tsx";
import { StartDisclosure } from "./StartDisclosure.tsx";

export function StartCopyButton({
  text,
  label,
}: {
  readonly text: string;
  readonly label: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void copyText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <IconButton
      small
      className="touch-target"
      label={copied ? t("code.copied") : label}
      onClick={handleCopy}
    >
      {copied ? (
        <Check className="size-3.5 text-[var(--success)]" strokeWidth={2} />
      ) : (
        <Copy className="size-3.5" strokeWidth={1.5} />
      )}
    </IconButton>
  );
}

/** Explicit opt-in view of everything that was sent, including the skill content. */
export function StartFullPromptPanel({
  messageId,
  fullPrompt,
}: {
  readonly messageId: string;
  readonly fullPrompt: string;
}) {
  const { t } = useTranslation();
  if (!fullPrompt.trim()) return null;

  return (
    <StartDisclosure
      id={`start-prompt:${messageId}`}
      showLabel={t("stream.startPrompt.viewFullPrompt")}
      hideLabel={t("stream.startPrompt.hideFullPrompt")}
      className="w-full items-end"
      triggerClassName="px-1"
    >
      <div className="mt-1 overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface)] text-left">
        <div className="flex h-8 items-center justify-between gap-2 border-b border-[var(--border)] pr-1 pl-3">
          <span className="truncate text-[11.5px] font-medium text-[var(--fg-muted)]">
            {t("stream.startPrompt.fullPromptLabel")}
          </span>
          <StartCopyButton text={fullPrompt} label={t("stream.startPrompt.copyFullPrompt")} />
        </div>
        <pre
          data-testid="start-full-prompt"
          className="max-h-[320px] overflow-y-auto overscroll-contain px-3 py-2 font-mono text-[11.5px] leading-[1.6] break-words [overflow-wrap:anywhere] whitespace-pre-wrap text-[var(--fg-muted)] select-text"
        >
          {fullPrompt}
        </pre>
      </div>
    </StartDisclosure>
  );
}
