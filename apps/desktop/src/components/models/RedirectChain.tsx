import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { type ModelChainChip, ModelChainChips } from "./ModelChainChips.tsx";
import { ModelDisplay } from "./ModelDisplay.tsx";
import { CopyRefButton } from "./ModelIdentityCard.tsx";
import { formatHealthKindLabel, formatHealthRemaining } from "./model-health-format.ts";
import type { DirectRedirectMatch, RedirectChainModel } from "./model-redirect-match.ts";

function RedirectChainDetails({
  match,
  now,
}: {
  readonly match: DirectRedirectMatch;
  readonly now: number;
}) {
  const { t } = useTranslation();
  const stateLabel = (model: RedirectChainModel): string | undefined => {
    if (model.inUse) return t("models.inUse");
    if (model.health) {
      return `${formatHealthKindLabel(model.health, t)} · ${formatHealthRemaining(model.health, now, t)}`;
    }
    switch (model.state) {
      case "disabled":
        return t("models.modelDisabled");
      case "missing":
        return t("models.redirectChain.missing");
      case "unavailable":
        return t("models.redirectChain.unavailable");
      default:
        return undefined;
    }
  };
  const row = (model: RedirectChainModel, note?: string) => {
    const state = stateLabel(model);
    return (
      <li key={model.ref} className="flex items-start gap-2">
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-1 text-[var(--fg)]">
            <ModelDisplay
              entry={model.entry ?? null}
              model={model.ref}
              name={model.name}
              provider={model.channel}
              qualifier={model.providerLabel}
              iconSize={12}
              className="min-w-0 text-[var(--fg)]"
              qualifierClassName="text-[var(--fg-muted)]"
            />
            {note && <span className="text-[var(--fg-subtle)]">({note})</span>}
          </span>
          <span className="block select-text break-all pl-4 font-mono text-[10.5px] text-[var(--fg-subtle)]">
            {model.ref}
          </span>
        </span>
        {state && (
          <span
            className={cn(
              "shrink-0",
              model.state === "available" ? "text-[var(--success)]" : "text-[var(--warning)]",
            )}
          >
            {state}
          </span>
        )}
        <CopyRefButton text={model.ref} />
      </li>
    );
  };
  return (
    <div className="w-max min-w-[260px] max-w-[min(420px,calc(100vw-48px))] space-y-2 text-[11.5px] leading-4">
      <div className="text-[11px] font-medium text-[var(--fg-muted)]">
        {t("models.identity.redirectedTo")}
      </div>
      <ol className="space-y-1.5">
        {match.targets.map((target) => row(target))}
        {match.rule.fallbackOnUnavailable !== false &&
          row(match.source, t("models.redirectChain.original"))}
      </ol>
    </div>
  );
}

export interface RedirectChainProps {
  readonly match: DirectRedirectMatch;
  /** Reference time for relative cooldown labels; defaults to render time. */
  readonly now?: number;
  /** Open the details on tap; turn off where a tap on the row must select it. */
  readonly touchDetails?: boolean;
}

/**
 * Inline redirect chain of a model row. When its row is too narrow for the whole
 * chain, it shows the target in use and `+N` instead.
 */
export function RedirectChain({ match, now = Date.now(), touchDetails = true }: RedirectChainProps) {
  const { t } = useTranslation();
  const slotRef = useRef<HTMLSpanElement>(null);
  const fullRef = useRef<HTMLSpanElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const { targets } = match;
  const collapsible = targets.length > 1;
  const compact = collapsible && overflowing;

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const full = fullRef.current;
    if (!collapsible || !slot || !full) return;
    const measure = () => setOverflowing(full.offsetWidth > slot.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    observer.observe(full);
    return () => observer.disconnect();
  }, [collapsible]);

  const chips = targets.map(
    (target): ModelChainChip => ({
      model: target.ref,
      entry: target.entry ?? null,
      name: target.name,
      provider: target.channel,
      available: target.state === "available",
      ...(target.qualifier ? { qualifier: target.qualifier } : {}),
      ...(target.inUse ? { inUseLabel: t("models.inUse") } : {}),
    }),
  );
  const shown = chips[Math.max(0, targets.findIndex((target) => target.inUse))]!;

  return (
    <Tooltip
      rich
      touchPopover={touchDetails}
      side="top"
      contentClassName="px-2.5 py-2"
      content={<RedirectChainDetails match={match} now={now} />}
    >
      <span
        ref={slotRef}
        data-redirect-chain={compact ? "compact" : "full"}
        // Gives up its width before the model name does.
        className="grid min-w-[72px] shrink-[999] grid-cols-[minmax(0,1fr)] items-center overflow-hidden"
      >
        {/* Stays in the grid cell while compact: its natural width decides when the chain fits again. */}
        <span
          ref={fullRef}
          aria-hidden={compact || undefined}
          className={cn(
            "col-start-1 row-start-1 flex items-center gap-1",
            collapsible ? "w-max" : "min-w-0",
            compact && "invisible",
          )}
        >
          <ModelChainChips chips={chips} leadingArrow truncateQualifier />
        </span>
        {compact && (
          <span className="col-start-1 row-start-1 flex min-w-0 items-center gap-1">
            <ModelChainChips chips={[shown]} leadingArrow truncateQualifier />
            <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--fg-subtle)]">
              +{targets.length - 1}
            </span>
          </span>
        )}
      </span>
    </Tooltip>
  );
}
