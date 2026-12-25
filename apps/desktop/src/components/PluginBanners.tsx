import type {
  UiBanner,
  UiBannerEntry,
  UiBannerItem,
  UiBannerItemStatus,
} from "@mira/ui-api";
import { UI_BANNER_UPDATED_TOPIC } from "@mira/ui-api";
import { AlertTriangle, ArrowUpRight, CheckCircle2, ChevronRight, X } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { navigateToTarget } from "../lib/app-navigator.ts";
import { cn } from "../lib/cn.ts";
import { humanizeError } from "../lib/humanize-error.ts";
import { useDisclosurePresence } from "../lib/use-ui-motion.ts";
import { getCoreClient, useSessionStore } from "../store/session-store.ts";
import { toast } from "../store/toast-store.ts";
import { IconButton } from "./ui/icon-button.tsx";
import { StatusDot, type StatusTone } from "./ui/status-dot.tsx";

const ITEM_TONE: Record<UiBannerItemStatus, StatusTone> = {
  pending: "idle",
  running: "running",
  done: "ok",
  failed: "error",
  interrupted: "waiting",
  skipped: "idle",
};

const STATUS_VAR: Record<UiBanner["status"], string> = {
  running: "var(--brand)",
  warning: "var(--warning)",
  error: "var(--danger)",
  done: "var(--success)",
};

/** Clamped 0..100 completion percentage; a finished banner without steps counts as full. */
export function bannerPercent(
  banner: Pick<UiBanner, "status" | "completed" | "total">,
): number {
  if (banner.total && banner.total > 0) {
    return Math.max(
      0,
      Math.min(100, Math.round(((banner.completed ?? 0) / banner.total) * 100)),
    );
  }
  return banner.status === "done" ? 100 : 0;
}

/** Single-brand rotating arc matching Mira's global running status language. */
function RunningSpinner() {
  return (
    <svg aria-hidden="true" viewBox="0 0 14 14" className="size-3.5 shrink-0 text-[var(--brand)]">
      <circle
        cx="7"
        cy="7"
        r="5.25"
        fill="none"
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="1.5"
      />
      <g className="status-arc-spin">
        <path
          d="M 7 1.75 A 5.25 5.25 0 0 1 12.25 7"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </g>
    </svg>
  );
}

function ItemChip({ item }: { readonly item: UiBannerItem }) {
  const hasTotal = item.total !== undefined && item.total > 0;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-[6px] border px-2 py-0.5 text-[11.5px] transition-colors duration-[120ms] ease-[var(--ease)]",
        item.status === "running"
          ? "border-[color-mix(in_srgb,var(--brand)_34%,var(--border))] bg-[color-mix(in_srgb,var(--brand)_7%,var(--surface))] font-medium text-[var(--fg)]"
          : item.status === "failed"
            ? "border-[color-mix(in_srgb,var(--danger)_34%,var(--border))] bg-[color-mix(in_srgb,var(--danger)_7%,var(--surface))] text-[var(--danger)]"
            : item.status === "interrupted"
              ? "border-[color-mix(in_srgb,var(--warning)_34%,var(--border))] bg-[color-mix(in_srgb,var(--warning)_7%,var(--surface))] text-[var(--warning)]"
              : "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-muted)]",
      )}
    >
      <StatusDot tone={ITEM_TONE[item.status]} size="sm" />
      <span>{item.label}</span>
      {hasTotal && (
        <span className="font-mono text-[11px] text-[var(--fg-muted)] tabular-nums">
          {item.completed ?? 0}/{item.total}
        </span>
      )}
    </span>
  );
}

function PluginBannerBar({ banner: current }: { readonly banner: UiBanner | null }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const lastRef = useRef<UiBanner | null>(current);
  if (current) lastRef.current = current;
  const visible = current !== null;
  const { mounted } = useDisclosurePresence(visible);
  const banner = lastRef.current;
  if (!mounted || !banner) return null;

  const groups = (banner.groups ?? []).filter((group) => group.items.length > 0);
  const logTail = banner.logTail ?? [];
  const hasDetails = groups.length > 0 || logTail.length > 0 || Boolean(banner.error);
  const percent = bannerPercent(banner);
  const hasTotal = banner.total !== undefined && banner.total > 0;
  const toneVar = STATUS_VAR[banner.status];
  const { action } = banner;

  const runAction = async () => {
    if (!action || busy) return;
    setBusy(true);
    try {
      if (action.command) {
        await getCoreClient().dispatch({
          name: action.command.id,
          payload: action.command.input ?? {},
        });
      } else if (action.navigate) {
        await navigateToTarget(action.navigate);
      }
    } catch (err: unknown) {
      toast.error(humanizeError(err, t).title);
    } finally {
      setBusy(false);
    }
  };

  const summary = (
    <>
      {banner.status === "running" ? (
        <RunningSpinner />
      ) : banner.status === "done" ? (
        <CheckCircle2 className="size-3.5 shrink-0 text-[var(--success)]" strokeWidth={1.5} />
      ) : (
        <AlertTriangle
          className="size-3.5 shrink-0"
          style={{ color: toneVar }}
          strokeWidth={1.5}
        />
      )}
      <span
        className="max-w-[45%] shrink-0 truncate text-[12.5px] font-medium tracking-[-0.01em] text-[var(--fg)]"
        style={
          banner.status === "warning" || banner.status === "error"
            ? { color: toneVar }
            : undefined
        }
      >
        {banner.title}
      </span>
      <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--fg-muted)]">
        {banner.detail}
      </span>
      {banner.note && (
        <span className="shrink-0 text-[11.5px] font-medium text-[var(--warning)] tabular-nums">
          {banner.note}
        </span>
      )}
      {hasTotal && (
        <span className="shrink-0 font-mono text-[11.5px] text-[var(--fg-muted)] tabular-nums">
          {`${banner.completed ?? 0}/${banner.total} · ${percent}%`}
        </span>
      )}
      {hasDetails && (
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-[var(--fg-muted)] transition-transform duration-[160ms] ease-[var(--ease)]",
            expanded && "rotate-90",
          )}
          strokeWidth={1.5}
        />
      )}
    </>
  );

  return (
    <div
      className="ui-disclosure shrink-0"
      data-open={visible ? "true" : "false"}
      inert={!visible || undefined}
    >
      <div className="ui-disclosure-inner">
        <div className="mira-thread-gutter pt-1">
          <div
            data-testid="plugin-banner"
            data-status={banner.status}
            className={cn(
              "mira-thread-col overflow-hidden rounded-[10px] border bg-[var(--surface-raised)] shadow-[var(--shadow-card)] transition-colors duration-[120ms] ease-[var(--ease)]",
              banner.status === "error"
                ? "border-[color-mix(in_srgb,var(--danger)_40%,var(--border))]"
                : banner.status === "warning"
                  ? "border-[color-mix(in_srgb,var(--warning)_40%,var(--border))]"
                  : "border-[var(--border)]",
            )}
          >
            <div className="relative flex h-9 items-center gap-1 pr-1.5">
              <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
                <div
                  className="h-full transition-[width,background-color] duration-[240ms] ease-[var(--ease)]"
                  style={{
                    width: `${percent}%`,
                    backgroundColor: `color-mix(in srgb, ${toneVar} 12%, transparent)`,
                  }}
                />
              </div>
              {hasDetails ? (
                <button
                  type="button"
                  aria-expanded={expanded}
                  aria-label={t("composer.banners.toggleDetails")}
                  onClick={() => setExpanded((v) => !v)}
                  className="relative z-[1] flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 pl-3 pr-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)]"
                >
                  {summary}
                </button>
              ) : (
                <div className="relative z-[1] flex h-full min-w-0 flex-1 items-center gap-2 pl-3 pr-1">
                  {summary}
                </div>
              )}
              {action && (
                <div className="relative z-[1] flex shrink-0 items-center">
                  <IconButton
                    small
                    label={action.label}
                    onClick={() => void runAction()}
                    disabled={busy}
                  >
                    {action.icon === "close" ? (
                      <X className="size-3.5" strokeWidth={1.5} />
                    ) : (
                      <ArrowUpRight className="size-3.5" strokeWidth={1.5} />
                    )}
                  </IconButton>
                </div>
              )}
            </div>

            {hasDetails && (
              <div className="ui-disclosure" data-open={expanded ? "true" : "false"}>
                <div className="ui-disclosure-inner" inert={!expanded || undefined}>
                  <div className="max-h-[300px] divide-y divide-[var(--border)] overflow-y-auto border-t border-[var(--border)]">
                    {groups.length > 0 && (
                      <div>
                        {groups.map((group) => (
                          <div
                            key={group.id}
                            className="flex flex-wrap items-center gap-1.5 px-3 py-2"
                          >
                            {group.label && (
                              <div className="flex w-full items-center justify-between text-[11px] font-medium text-[var(--fg-muted)]">
                                <span>{group.label}</span>
                                <span className="font-mono font-normal tabular-nums">
                                  {
                                    group.items.filter(
                                      (item) =>
                                        item.status === "done" || item.status === "skipped",
                                    ).length
                                  }
                                  /{group.items.length}
                                </span>
                              </div>
                            )}
                            {group.items.map((item) => (
                              <ItemChip key={item.id} item={item} />
                            ))}
                          </div>
                        ))}
                      </div>
                    )}
                    {banner.error && (
                      <div className="whitespace-pre-wrap break-words px-3 py-2 text-[11.5px] text-[var(--danger)]">
                        {banner.error}
                      </div>
                    )}
                    {logTail.length > 0 && (
                      <pre className="max-h-28 overflow-auto px-3 py-2 font-mono text-[11px] leading-[16px] text-[var(--fg-muted)]">
                        {logTail.join("\n")}
                      </pre>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

type BannerSlots = readonly { readonly id: string; readonly banner: UiBanner | null }[];

/** Keeps banners that disappeared as `null` slots so they can play their closing motion. */
export function mergeBannerSlots(
  previous: BannerSlots,
  entries: readonly UiBannerEntry[],
): BannerSlots {
  const incoming = new Set(entries.map((entry) => entry.id));
  return [
    ...entries.map(({ id, banner }) => ({ id, banner })),
    ...previous
      .filter((slot) => !incoming.has(slot.id))
      .map((slot) => ({ id: slot.id, banner: null })),
  ];
}

/**
 * Plugin banners (`ui.composer.top`) pinned above the conversation. Scoped to the root
 * thread session, so they stay put across sub-agent tabs and brief reconnects.
 */
export const PluginBanners = memo(function PluginBanners({
  sessionId,
}: {
  readonly sessionId: string | null;
}) {
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const [state, setState] = useState<{
    readonly sessionId: string | null;
    readonly slots: BannerSlots;
  }>({ sessionId, slots: [] });

  useEffect(() => {
    if (!connected) return;
    const client = getCoreClient();
    let latest = 0;
    let cancelled = false;
    const refresh = async () => {
      const seq = ++latest;
      try {
        const entries = await client.query<{ sessionId?: string }, UiBannerEntry[]>({
          name: "ui.banners",
          params: sessionId ? { sessionId } : {},
        });
        if (cancelled || seq !== latest || !Array.isArray(entries)) return;
        setState((prev) => ({
          sessionId,
          slots: mergeBannerSlots(prev.sessionId === sessionId ? prev.slots : [], entries),
        }));
      } catch {
        // Older Core, denied remote scope or a dropped connection: keep what is shown.
      }
    };
    const unsubscribe = client.subscribe(UI_BANNER_UPDATED_TOPIC, () => void refresh());
    void refresh();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [connected, sessionId]);

  if (state.sessionId !== sessionId) return null;
  return state.slots.map((slot) => (
    <PluginBannerBar key={`${sessionId ?? ""}:${slot.id}`} banner={slot.banner} />
  ));
});
