import { Check, ChevronRight, Terminal, Wrench, X } from "lucide-react";
import type { TFunction } from "i18next";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  formatAcpStepInlineText,
  hasAcpThinkingMarkers,
  parseAcpThinking,
  type AcpThinkingStep,
  type AcpThinkingSummary,
  type AcpWaitingNotice,
  type ParsedAcpThinking,
} from "../../lib/acp-thinking.ts";
import { cn } from "../../lib/cn.ts";
import { requestOpenFile } from "../../lib/diff-parser.ts";
import {
  formatCompactWorkDuration,
  formatDuration,
} from "../../lib/tool-display.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import { useStreamDisclosureItem } from "./stream-disclosure-context.tsx";

export interface ThinkingBlockProps {
  readonly blockId?: string;
  readonly thinking: string;
  readonly streaming: boolean;
  readonly startedAt?: number | undefined;
  readonly endedAt?: number | undefined;
  readonly compact?: boolean;
  readonly cwd?: string;
}

const MIN_VISIBLE_THINKING_DURATION_MS = 500;

function AcpStepStatusIcon({
  status,
  streaming,
}: {
  readonly status: AcpThinkingStep["status"];
  readonly streaming: boolean;
}) {
  if (status === "done") {
    return (
      <Check
        aria-hidden="true"
        className="size-3 text-[var(--success)]/80"
        strokeWidth={2}
      />
    );
  }
  if (status === "error") {
    return (
      <X
        aria-hidden="true"
        className="size-3 text-[var(--danger)]"
        strokeWidth={2}
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-1.5 rounded-full bg-[var(--fg-muted)]",
        streaming && "status-breathe",
      )}
    />
  );
}

function AcpStepRow({
  step,
  streaming,
}: {
  readonly step: AcpThinkingStep;
  readonly streaming: boolean;
}) {
  const canOpenFile = step.kind === "file" && Boolean(step.filePath);

  const labelContent = (
    <>
      {step.kind === "file" ? (
        <FileTypeIcon
          path={step.filePath ?? step.label}
          className="size-3 shrink-0"
        />
      ) : step.kind === "command" ? (
        <Terminal
          aria-hidden="true"
          className="size-3 shrink-0 text-[var(--fg-subtle)]/75"
          strokeWidth={1.5}
        />
      ) : (
        <Wrench
          aria-hidden="true"
          className="size-3 shrink-0 text-[var(--fg-subtle)]/75"
          strokeWidth={1.5}
        />
      )}
      <span
        className={cn(
          "min-w-0 truncate",
          step.kind === "command"
            ? "font-mono text-[11.5px]"
            : "font-sans text-[12px] font-medium",
          step.status === "error"
            ? "text-[var(--danger)]"
            : "text-[var(--fg-muted)]",
          canOpenFile &&
            "transition-colors duration-[120ms] group-hover/acpfile:text-[var(--brand)]",
        )}
      >
        {step.label}
      </span>
      {step.detail && (
        <span className="min-w-0 shrink truncate font-mono text-[11px] text-[var(--fg-subtle)]/75">
          {step.detail}
        </span>
      )}
    </>
  );

  return (
    <Tooltip content={step.raw}>
      <li className="flex min-h-[22px] items-center gap-1.5 text-[12px] leading-[18px]">
        <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
          <AcpStepStatusIcon status={step.status} streaming={streaming} />
        </span>
        {canOpenFile && step.filePath ? (
          <button
            type="button"
            onClick={() => requestOpenFile({ path: step.filePath! })}
            className="group/acpfile inline-flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[4px] px-0.5 text-left transition-colors duration-[120ms] hover:bg-[var(--brand-soft)]"
          >
            {labelContent}
          </button>
        ) : (
          <span className="inline-flex min-w-0 flex-1 items-center gap-1.5">
            {labelContent}
          </span>
        )}
        {step.count > 1 && (
          <span className="shrink-0 font-mono text-[10.5px] text-[var(--fg-subtle)]/75 tabular-nums">
            ×{step.count}
          </span>
        )}
      </li>
    </Tooltip>
  );
}

function AcpWaitingRow({ waiting }: { readonly waiting: AcpWaitingNotice }) {
  const { t } = useTranslation();
  return (
    <Tooltip content={waiting.raw}>
      <li className="flex min-h-[22px] items-center gap-1.5 text-[11.5px] leading-[18px] text-[var(--fg-subtle)]">
        <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
          <span
            aria-hidden="true"
            className="size-1.5 rounded-full bg-[var(--fg-subtle)] status-breathe"
          />
        </span>
        <span className="truncate">
          {t("stream.waitingAgent", { agent: waiting.agent })}
        </span>
        {waiting.silent && (
          <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]/75 tabular-nums">
            · {waiting.silent}
          </span>
        )}
      </li>
    </Tooltip>
  );
}

const ACP_COLLAPSE_THRESHOLD = 12;
const ACP_COLLAPSE_HEAD = 3;
const ACP_COLLAPSE_TAIL = 5;

/** Formats the live one-line status text for an active ACP thinking stream. */
export function formatAcpLiveHeaderText(
  summary: AcpThinkingSummary,
  t: TFunction,
): string | null {
  if (summary.waiting) {
    const base = t("stream.waitingAgent", { agent: summary.waiting.agent });
    return summary.waiting.silent ? `${base} · ${summary.waiting.silent}` : base;
  }
  if (summary.activeStep) {
    const name = formatAcpStepInlineText(summary.activeStep);
    if (summary.activeStep.kind === "file") {
      return t("stream.acpActionFile", { name });
    }
    if (summary.activeStep.kind === "command") {
      return t("stream.acpActionCommand", { name });
    }
    return t("stream.acpActionTool", { name });
  }
  return null;
}

function AcpStepsSegmentList({
  steps,
  waiting,
  streaming,
}: {
  readonly steps: readonly AcpThinkingStep[];
  readonly waiting?: AcpWaitingNotice;
  readonly streaming: boolean;
}) {
  const { t } = useTranslation();
  const [expandedAll, setExpandedAll] = useState(false);

  const shouldCollapse =
    !streaming && !expandedAll && steps.length > ACP_COLLAPSE_THRESHOLD;

  if (!shouldCollapse) {
    return (
      <ul className="space-y-0.5">
        {steps.map((step) => (
          <AcpStepRow key={step.id} step={step} streaming={streaming} />
        ))}
        {waiting && <AcpWaitingRow waiting={waiting} />}
      </ul>
    );
  }

  const head = steps.slice(0, ACP_COLLAPSE_HEAD);
  const middle = steps.slice(ACP_COLLAPSE_HEAD, steps.length - ACP_COLLAPSE_TAIL);
  const middleErrors = middle.filter((s) => s.status === "error");
  const hiddenCount = middle.length - middleErrors.length;
  const tail = steps.slice(steps.length - ACP_COLLAPSE_TAIL);

  return (
    <ul className="space-y-0.5">
      {head.map((step) => (
        <AcpStepRow key={step.id} step={step} streaming={false} />
      ))}
      {middleErrors.map((step) => (
        <AcpStepRow key={step.id} step={step} streaming={false} />
      ))}
      {hiddenCount > 0 && (
        <li>
          <button
            type="button"
            onClick={() => setExpandedAll(true)}
            className="inline-flex h-[22px] cursor-pointer items-center gap-1 rounded-[4px] px-1 text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]"
          >
            <ChevronRight className="size-3 shrink-0 opacity-70" strokeWidth={1.5} />
            <span>{t("stream.acpShowMoreSteps", { count: hiddenCount })}</span>
          </button>
        </li>
      )}
      {tail.map((step) => (
        <AcpStepRow key={step.id} step={step} streaming={false} />
      ))}
    </ul>
  );
}

function AcpStructuredThinkingBody({
  parsed,
  streaming,
}: {
  readonly parsed: ParsedAcpThinking;
  readonly streaming: boolean;
}) {
  return (
    <div
      className="space-y-2 border-l border-[var(--border)] pl-3"
      data-acp-thinking="true"
    >
      {parsed.segments.map((seg) => {
        if (seg.kind === "prose") {
          return (
            <MarkdownContent
              key={seg.id}
              content={seg.text}
              streaming={streaming}
              className="mira-prose-muted text-[12.5px] leading-[19px] text-[var(--fg-subtle)]"
            />
          );
        }
        return (
          <AcpStepsSegmentList
            key={seg.id}
            steps={seg.steps}
            waiting={seg.waiting}
            streaming={streaming}
          />
        );
      })}
    </div>
  );
}

export const ThinkingBlock = memo(function ThinkingBlock({
  blockId,
  thinking,
  streaming,
  startedAt,
  endedAt,
  compact = false,
  cwd,
}: ThinkingBlockProps) {
  const { t } = useTranslation();
  const fallbackId = useId();
  const disclosureId = blockId ?? `thinking:${fallbackId}`;
  const { open, toggle } = useStreamDisclosureItem(disclosureId);
  const disclosure = useDisclosurePresence(open);
  const mountTimeRef = useRef<number>(Date.now());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef<boolean>(true);
  const [liveNow, setLiveNow] = useState<number>(() => Date.now());
  const isAcpThinking = useMemo(() => hasAcpThinkingMarkers(thinking), [thinking]);
  const parsedAcp = useMemo(
    () =>
      isAcpThinking ? parseAcpThinking(thinking, { streaming, cwd }) : null,
    [isAcpThinking, thinking, streaming, cwd],
  );

  useEffect(() => {
    if (!open || !streaming || !parsedAcp) return;
    const el = scrollContainerRef.current;
    if (el && pinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, streaming, parsedAcp, thinking]);

  useEffect(() => {
    if (open && streaming) {
      pinnedToBottomRef.current = true;
    }
  }, [open, streaming]);

  useEffect(() => {
    if (compact || !streaming) return;
    setLiveNow(Date.now());
    const timer = setInterval(() => setLiveNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [compact, streaming]);

  const elapsedMs =
    !streaming &&
    startedAt !== undefined &&
    endedAt !== undefined &&
    endedAt > startedAt
      ? endedAt - startedAt
      : 0;
  const liveElapsedMs =
    !compact && streaming
      ? Math.max(0, liveNow - (startedAt ?? mountTimeRef.current))
      : 0;
  const durationText =
    elapsedMs >= MIN_VISIBLE_THINKING_DURATION_MS
      ? formatDuration(elapsedMs)
      : null;
  const doneText =
    !compact && !streaming && elapsedMs >= MIN_VISIBLE_THINKING_DURATION_MS
      ? t("stream.thoughtFor", {
          duration: formatCompactWorkDuration(elapsedMs),
        })
      : null;
  const liveDuration =
    !compact && streaming && liveElapsedMs >= 1000
      ? formatCompactWorkDuration(liveElapsedMs)
      : null;

  const headerLabel = useMemo(() => {
    if (!parsedAcp) {
      return streaming
        ? t("stream.thinking")
        : (doneText ?? t("stream.thought"));
    }
    if (streaming) {
      return formatAcpLiveHeaderText(parsedAcp, t) ?? t("stream.thinking");
    }
    if (parsedAcp.totalSteps > 0) {
      return t("stream.acpThoughtSteps", { count: parsedAcp.totalSteps });
    }
    return doneText ?? t("stream.thought");
  }, [parsedAcp, streaming, doneText, t]);

  const streamingStepBadge =
    streaming && parsedAcp && parsedAcp.totalSteps > 0
      ? t("stream.acpStepCount", { count: parsedAcp.totalSteps })
      : null;
  const errorBadge =
    parsedAcp && parsedAcp.errorCount > 0
      ? t("stream.acpErrorCount", { count: parsedAcp.errorCount })
      : null;

  return (
    <div data-find-unit={blockId}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className={cn(
          "group/think max-w-full cursor-pointer items-center gap-1.5 rounded-md text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg-muted)]",
          compact
            ? "flex h-6.5 w-full px-1.5 text-left text-[12px]"
            : "inline-flex h-6.5 -ml-1.5 px-1.5 text-[12.5px]",
        )}
      >
        {streaming && compact && (
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-[var(--fg-muted)] status-breathe"
          />
        )}
        <span
          className={cn(
            "min-w-0 truncate",
            compact && "flex-1",
            streaming && "shimmer-text",
          )}
        >
          {headerLabel}
        </span>
        {streamingStepBadge && (
          <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]/75 tabular-nums">
            · {streamingStepBadge}
          </span>
        )}
        {errorBadge && (
          <span className="shrink-0 font-mono text-[11px] text-[var(--danger)] tabular-nums">
            · {errorBadge}
          </span>
        )}
        {liveDuration && (
          <span className="shrink-0 font-sans text-[12px] text-[var(--fg-subtle)]/80 tabular-nums">
            {liveDuration}
          </span>
        )}
        {!doneText && durationText && (
          <span
            className={cn(
              "shrink-0 font-mono text-[11px] text-[var(--fg-subtle)]/75 tabular-nums",
              compact &&
                "touch-reveal opacity-0 transition-opacity duration-[120ms] group-hover/think:opacity-100 group-focus-within/think:opacity-100",
            )}
          >
            {compact ? durationText : `· ${durationText}`}
          </span>
        )}
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition duration-[140ms] ease-[var(--ease)]",
            compact
              ? "touch-reveal opacity-0 group-hover/think:opacity-100 group-focus-within/think:opacity-100"
              : "opacity-70 group-hover/think:opacity-100",
            open && "rotate-90 opacity-100",
          )}
          strokeWidth={1.5}
        />
      </button>

      <div
        className="ui-disclosure"
        data-open={open ? "true" : "false"}
        inert={!open || undefined}
      >
        <div className="ui-disclosure-inner">
          {disclosure.mounted && (
            <div
              ref={scrollContainerRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                pinnedToBottomRef.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
              }}
              className={cn(
                "mt-1 overflow-auto text-[12.5px] leading-[19px] text-[var(--fg-subtle)]",
                parsedAcp ? "max-h-80" : "max-h-56",
                compact
                  ? "mb-1 pl-4"
                  : parsedAcp
                    ? "pl-1"
                    : "pl-3.5",
              )}
            >
              {parsedAcp ? (
                <AcpStructuredThinkingBody
                  parsed={parsedAcp}
                  streaming={streaming}
                />
              ) : (
                <MarkdownContent
                  content={thinking}
                  streaming={streaming}
                  className="mira-prose-muted text-[12.5px] leading-[19px] text-[var(--fg-subtle)]"
                />
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
