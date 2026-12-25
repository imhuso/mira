import { copyText } from "../../lib/clipboard.ts";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

/** Compact always-visible copy button used in tool detail headers. */
export function CopyMiniButton({ text }: { readonly text: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const onCopy = () => {
    void copyText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  return (
    <button
      type="button"
      onClick={onCopy}
      aria-label={copied ? t("code.copied") : t("code.copy")}
      className="touch-target inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
    >
      {copied ? (
        <Check className="size-3 text-[var(--success)]" strokeWidth={2} />
      ) : (
        <Copy className="size-3" strokeWidth={1.5} />
      )}
      <span>{copied ? t("code.copied") : t("code.copy")}</span>
    </button>
  );
}
