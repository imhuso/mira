import { ShieldOff } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLayoutMode } from "../../lib/layout-mode.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";
import type { PrivacyStatus } from "../settings/privacy-policy.ts";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.tsx";

/** Tells the user that masking is on but the selected model's engine cannot apply it. */
export function PrivacyUnsupportedBadge() {
  const { t } = useTranslation();
  // The phone tray has no room for the label next to the model name.
  const compact = useLayoutMode() === "compact";
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const provider = useSessionStore((s) => s.selectedModel?.provider);
  const [status, setStatus] = useState<PrivacyStatus | null>(null);

  useEffect(() => {
    if (!connected || !provider) return;
    let live = true;
    const load = () =>
      getCoreClient()
        .query({ name: "privacy.status", params: {} })
        .then((next) => {
          if (live) setStatus(next as PrivacyStatus);
        })
        .catch(() => {});
    void load();
    const off = getCoreClient().onEvent((event) => {
      if (event.topic === "config.updated" || event.topic === "privacy.updated") void load();
    });
    return () => {
      live = false;
      off();
    };
  }, [connected, provider]);

  const reason = status?.providers.find((p) => p.id === provider)?.reason;
  if (reason !== "runtime-unsupported") return null;
  const label = t("composer.privacyUnsupported");
  return (
    <Popover>
      <PopoverTrigger
        aria-label={label}
        className="touch-target inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 text-[12px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] data-[state=open]:bg-[var(--hover)]"
      >
        <ShieldOff aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.5} />
        {!compact && label}
      </PopoverTrigger>
      <PopoverContent side="top" className="w-[264px] space-y-1 p-3">
        <div className="text-[12.5px] font-medium text-[var(--fg)]">
          {t("composer.privacyUnsupportedTitle")}
        </div>
        <p className="text-[12px] leading-[18px] text-[var(--fg-muted)]">
          {t("composer.privacyUnsupportedHint")}
        </p>
      </PopoverContent>
    </Popover>
  );
}
