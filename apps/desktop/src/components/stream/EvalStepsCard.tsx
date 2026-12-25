import { copyText } from "../../lib/clipboard.ts";
import type { ToolProgressStep } from "@mira/runtime-api";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { activeHeavyWait } from "../../lib/heavy-wait.ts";
import {
  extractToolOutput,
  formatDuration,
  summarizeEvalCode,
} from "../../lib/tool-display.ts";
import type { ToolCallItem } from "../../store/session-store.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

const OUTPUT_PREVIEW_MAX_LINES = 8;
const OUTPUT_PREVIEW_MAX_CHARS = 600;
const STEPS_PREVIEW_MAX_ROWS = 8;

function splitTopLevelChainedCommand(command: string): string[] | null {
  if (command.includes("\n")) return null;
  const parts: string[] = [];
  let quote: "'" | '"' | "`" | null = null;
  let parenDepth = 0;
  let braceDepth = 0;
  let start = 0;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "`") {
      if (ch === "`") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth--;
      continue;
    }
    if (parenDepth === 0 && braceDepth === 0) {
      if (ch === "&" && command[i + 1] === "&") {
        const seg = command.slice(start, i).trim();
        if (seg) parts.push(seg);
        i++;
        start = i + 1;
        continue;
      }
      if (ch === ";" && command[i + 1] !== ";") {
        const seg = command.slice(start, i).trim();
        if (seg) parts.push(seg);
        start = i + 1;
      }
    }
  }
  const tail = command.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.length >= 2 ? parts : null;
}

/** Calm monochrome shell token formatter for step rows (avoids competing with status icons). */
function renderHighlightedShellLine(text: string, isFailed: boolean) {
  if (isFailed) {
    return text;
  }
  if (/^cd\s+\S/.test(text)) {
    return <span className="text-[var(--fg-subtle)]">{text}</span>;
  }
  const firstSpace = text.search(/\s/);
  if (firstSpace === -1) {
    return <span className="text-[var(--fg)]">{text}</span>;
  }
  return (
    <>
      <span className="text-[var(--fg)]">{text.slice(0, firstSpace)}</span>
      <span className="text-[var(--fg-muted)]">{text.slice(firstSpace)}</span>
    </>
  );
}

function buildFallbackBashSteps(
  command: string,
  toolStatus: ToolCallItem["status"],
): ToolProgressStep[] {
  const status: ToolProgressStep["status"] =
    toolStatus === "done"
      ? "ok"
      : toolStatus === "error"
        ? "error"
        : toolStatus === "interrupted"
          ? "skipped"
          : "pending";
  const chained = splitTopLevelChainedCommand(command);
  if (chained) {
    return chained.map((label, i) => ({
      id: `l${i + 1}`,
      label,
      depth: 0,
      status,
    }));
  }
  const steps: ToolProgressStep[] = [];
  const rawLines = command.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const leadingSpaces = raw.length - raw.trimStart().length;
    steps.push({
      id: `l${i + 1}`,
      label: trimmed,
      depth: Math.min(4, Math.floor(leadingSpaces / 2)),
      status,
    });
  }
  return steps;
}

function formatTimeoutShort(ms: number): string {
  const secs = Math.max(1, Math.round(ms / 1000));
  if (secs < 60) return `${secs}s`;
  if (secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

function StepStatusIcon({ status }: { readonly status: ToolProgressStep["status"] }) {
  switch (status) {
    case "running":
      return (
        <span
          className="inline-block text-[10.5px] leading-none text-[var(--brand)]"
          aria-hidden="true"
        >
          ▶
        </span>
      );
    case "ok":
      return (
        <Check
          className="size-3.5 text-[var(--success)]"
          strokeWidth={1.85}
          aria-hidden="true"
        />
      );
    case "error":
      return (
        <X
          className="size-3.5 text-[var(--danger)]"
          strokeWidth={1.85}
          aria-hidden="true"
        />
      );
    case "skipped":
      return (
        <span
          className="inline-block h-[1.5px] w-2 rounded-full bg-[var(--fg-subtle)]/50"
          aria-hidden="true"
        />
      );
    case "pending":
    default:
      return (
        <span
          className="inline-block size-1.5 rounded-full bg-[var(--fg-subtle)]/45"
          aria-hidden="true"
        />
      );
  }
}

/**
 * Step-highlighting execution card for `eval` and any tool emitting `steps` progress.
 *
 * Strictly zero layout shift:
 * - Every step row has fixed height (`h-7`) and fixed-width status / duration slots.
 * - Highlight transitions use `120ms` with `var(--ease)`.
 * - Output pane has a fixed collapsed height (`h-36`), auto-scrolls to bottom while
 *   running, and expands smoothly on demand.
 */
export const EvalStepsCard = memo(function EvalStepsCard({
  tool,
  awaitingApproval = false,
  embedded = false,
  cwd,
}: {
  readonly tool: ToolCallItem;
  readonly awaitingApproval?: boolean;
  readonly embedded?: boolean;
  readonly cwd?: string | undefined;
}) {
  const { t } = useTranslation();
  const [expandedOutput, setExpandedOutput] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState(false);
  const [userToggledOpen, setUserToggledOpen] = useState<boolean | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const outputRef = useRef<HTMLPreElement | null>(null);
  const activeStepRef = useRef<HTMLDivElement | null>(null);
  const stepStartRef = useRef<Map<string, number>>(new Map());

  const isRunning = tool.status === "running";
  // Waiting for a heavy-task slot is not executing: no spinner, no elapsed budget.
  const isActivelyRunning = isRunning && !awaitingApproval && !activeHeavyWait(tool);
  const shouldAutoOpen =
    embedded || isRunning || awaitingApproval || tool.status === "error";
  const isCardOpen = embedded ? true : (userToggledOpen ?? shouldAutoOpen);

  const inputRec =
    tool.input && typeof tool.input === "object" && !Array.isArray(tool.input)
      ? (tool.input as Record<string, unknown>)
      : null;

  const steps = useMemo(() => {
    if (tool.steps && tool.steps.length > 0) return tool.steps;
    if (tool.name === "bash" && typeof inputRec?.command === "string") {
      const derived = buildFallbackBashSteps(inputRec.command, tool.status);
      if (derived.length >= 2) return derived;
    }
    return [];
  }, [inputRec?.command, tool.name, tool.status, tool.steps]);

  const copyableSource = useMemo(() => {
    if (typeof inputRec?.command === "string" && inputRec.command.trim()) {
      return inputRec.command.trim();
    }
    if (typeof inputRec?.code === "string" && inputRec.code.trim()) {
      return inputRec.code.trim();
    }
    return "";
  }, [inputRec?.code, inputRec?.command]);

  const handleCopySource = useCallback(() => {
    if (!copyableSource) return;
    void copyText(copyableSource);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [copyableSource]);

  const codePreview = useMemo(() => {
    if (steps.length > 0) return "";
    if (tool.name === "eval" && typeof inputRec?.code === "string") {
      return inputRec.code.trim();
    }
    return "";
  }, [inputRec?.code, steps.length, tool.name]);

  // Record local start timestamp for each step as it transitions to running
  for (const step of steps) {
    if (step.status === "running" && !stepStartRef.current.has(step.id)) {
      stepStartRef.current.set(step.id, Date.now());
    }
  }

  // Live refresh elapsed timers only while actually executing (paused while awaiting approval)
  useEffect(() => {
    if (!isActivelyRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [isActivelyRunning]);

  const derivedEvalSummary = useMemo(
    () =>
      tool.name === "eval" && typeof inputRec?.code === "string"
        ? summarizeEvalCode(inputRec.code, cwd)
        : null,
    [cwd, inputRec?.code, tool.name],
  );

  const title =
    (typeof inputRec?.title === "string" && inputRec.title.trim()) ||
    derivedEvalSummary ||
    (typeof inputRec?.lang === "string"
      ? `eval (${inputRec.lang})`
      : tool.name === "eval"
        ? "eval"
        : tool.name);

  const defaultTimeoutSec = tool.name === "bash" ? 30 : 60;
  const totalTimeoutSec =
    typeof inputRec?.timeout === "number" &&
    Number.isFinite(inputRec.timeout) &&
    inputRec.timeout > 0
      ? Math.round(inputRec.timeout)
      : defaultTimeoutSec;

  const totalElapsedMs = useMemo(() => {
    if (awaitingApproval || tool.startedAt === undefined) return 0;
    const end = isActivelyRunning ? now : (tool.endedAt ?? now);
    return Math.max(0, end - tool.startedAt);
  }, [awaitingApproval, isActivelyRunning, now, tool.endedAt, tool.startedAt]);

  const finalOutputText = useMemo(() => {
    const extracted = extractToolOutput(tool.output, "bash").text;
    const raw =
      extracted && extracted.trim().length > 0 && !isRunning
        ? extracted
        : tool.streamOutput || extracted || "";
    return raw.trimEnd();
  }, [isRunning, tool.output, tool.streamOutput]);

  const outputLineCount = useMemo(() => {
    if (!finalOutputText) return 0;
    let lines = 1;
    for (let i = 0; i < finalOutputText.length; i++) {
      if (finalOutputText.charCodeAt(i) === 10) lines++;
    }
    return lines;
  }, [finalOutputText]);

  const outputExceedsPreview =
    outputLineCount > OUTPUT_PREVIEW_MAX_LINES ||
    finalOutputText.length > OUTPUT_PREVIEW_MAX_CHARS;

  // Keep active step visible inside windowed step list while running
  const activeStepId =
    tool.currentStepId ?? steps.find((s) => s.status === "running")?.id;
  useEffect(() => {
    if (isActivelyRunning && activeStepId && activeStepRef.current) {
      activeStepRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [activeStepId, isActivelyRunning]);

  // Auto-scroll output to bottom while running
  useEffect(() => {
    if (isRunning && outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [finalOutputText, isRunning]);

  const completedCount = steps.filter(
    (s) => s.status === "ok" || s.status === "error" || s.status === "skipped",
  ).length;

  const hasMeaningfulOutput =
    finalOutputText.length > 0 &&
    finalOutputText.trim() !== "(no output)";

  const showFooter =
    awaitingApproval ||
    isActivelyRunning ||
    outputExceedsPreview ||
    expandedOutput;

  const cardBody = (
    <>
      {embedded && (steps.length > 0 || copyableSource) && (
        <div className="flex h-7 items-center justify-between gap-2 border-b border-[var(--border)] px-2.5 text-[11px] text-[var(--fg-subtle)]">
          <span className="truncate font-mono">
            {typeof inputRec?.lang === "string"
              ? `eval · ${inputRec.lang}`
              : tool.name}
            {steps.length > 0 ? ` · ${completedCount}/${steps.length}` : ""}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            {steps.length > STEPS_PREVIEW_MAX_ROWS && (
              <button
                type="button"
                aria-expanded={expandedSteps}
                onClick={() => setExpandedSteps((v) => !v)}
                className="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] [transition-timing-function:var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                {expandedSteps ? (
                  <>
                    <ChevronUp className="size-3" strokeWidth={1.5} />
                    <span>{t("stream.collapseMessage")}</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="size-3" strokeWidth={1.5} />
                    <span>{steps.length}</span>
                  </>
                )}
              </button>
            )}
            {copyableSource && (
              <IconButton
                small
                label={
                  copied
                    ? t("code.copied")
                    : t("stream.copy")
                }
                onClick={handleCopySource}
              >
                {copied ? (
                  <Check className="size-3 text-[var(--success)]" strokeWidth={1.85} />
                ) : (
                  <Copy className="size-3" strokeWidth={1.5} />
                )}
              </IconButton>
            )}
          </div>
        </div>
      )}

      {/* Step rows (quiet list without heavy grid dividers; zero layout shift) */}
      {steps.length > 0 && (
        <div
          className={cn(
            "space-y-0.5 px-1.5 pb-1.5 pt-1",
            !expandedSteps &&
              steps.length > STEPS_PREVIEW_MAX_ROWS &&
              "max-h-[232px] overflow-auto",
          )}
          role="list"
          aria-label={t("stream.executionSteps")}
        >
          {steps.map((step) => {
            const isCurrent =
              step.status === "running" ||
              (isActivelyRunning && tool.currentStepId === step.id);
            const isFailed = step.status === "error";
            const isSkipped = step.status === "skipped";
            const isDimmed = (isActivelyRunning && !isCurrent) || isSkipped;
            const depth = Math.max(0, Math.min(6, step.depth ?? 0));
            const liveStepMs =
              step.elapsedMs !== undefined
                ? step.elapsedMs
                : step.status === "running"
                  ? Math.max(0, now - (stepStartRef.current.get(step.id) ?? now))
                  : undefined;

            return (
              <div
                key={step.id}
                ref={isCurrent ? activeStepRef : undefined}
                role="listitem"
                data-step-id={step.id}
                data-step-status={step.status}
                data-step-active={isCurrent ? "true" : undefined}
                style={{ paddingLeft: `${12 + depth * 16}px` }}
                className={cn(
                  "flex h-6.5 items-center gap-2 rounded-[6px] pr-2.5 transition-[background-color,color,opacity] duration-[120ms] [transition-timing-function:var(--ease)]",
                  isCurrent &&
                    "bg-[var(--hover)] font-medium text-[var(--fg)]",
                  isFailed && !isCurrent && "bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] text-[var(--danger)]",
                  !isCurrent && !isFailed && "text-[var(--fg-muted)]",
                  isDimmed && "opacity-50",
                )}
              >
                <span className="flex w-4 shrink-0 items-center justify-center">
                  <StepStatusIcon status={step.status} />
                </span>

                {step.timeoutMs !== undefined && (
                  <span className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10.5px] text-[var(--fg-subtle)] tabular-nums">
                    <Clock className="size-2.5" strokeWidth={1.5} aria-hidden="true" />
                    {formatTimeoutShort(step.timeoutMs)}
                  </span>
                )}

                <Tooltip content={step.label} side="top">
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate font-mono text-[11.5px]",
                      isCurrent && "font-medium text-[var(--fg)]",
                      isFailed && "text-[var(--danger)]",
                    )}
                  >
                    {renderHighlightedShellLine(step.label, isFailed)}
                  </span>
                </Tooltip>

                <span
                  className={cn(
                    "w-14 shrink-0 text-right font-mono text-[10.5px] tabular-nums",
                    isFailed
                      ? "text-[var(--danger)]"
                      : isCurrent
                        ? "text-[var(--fg)]"
                        : "text-[var(--fg-subtle)]",
                  )}
                >
                  {liveStepMs !== undefined ? formatDuration(liveStepMs) : ""}
                </span>
              </div>
            );
          })}
        </div>
      )}

      {/* Compact source preview for eval calls that don't emit explicit steps */}
      {codePreview.length > 0 && (
        <pre className="max-h-[112px] overflow-auto px-3 py-2 font-mono text-[11.5px] leading-[18px] text-[var(--fg-muted)] whitespace-pre-wrap [overflow-wrap:anywhere]">
          {codePreview}
        </pre>
      )}

      {/* Output pane (only rendered when there is real output, hiding empty "(no output)" noise) */}
      {(hasMeaningfulOutput || (isActivelyRunning && steps.length === 0)) && (
        <div
          className={cn(
            (steps.length > 0 || codePreview.length > 0) &&
              "border-t border-[var(--border)]",
          )}
        >
          <pre
            ref={outputRef}
            className={cn(
              "overflow-auto px-3 py-2 font-mono text-[11.5px] leading-[18px] text-[var(--fg-muted)] whitespace-pre-wrap [overflow-wrap:anywhere]",
              expandedOutput ? "max-h-[480px]" : "max-h-[180px]",
            )}
          >
            {finalOutputText || (isActivelyRunning ? "…" : "")}
          </pre>
        </div>
      )}

      {/* Footer: shown only when actively running, awaiting approval, or output needs expand toggle */}
      {showFooter && (
        <div className="flex h-7 items-center justify-between gap-2 border-t border-[var(--border)] px-3 text-[11px] text-[var(--fg-subtle)]">
          {awaitingApproval ? (
            <span
              data-testid="eval-awaiting-approval"
              className="inline-flex items-center gap-1.5 font-mono text-[var(--warning)] tabular-nums"
            >
              <Clock className="size-3 shrink-0" strokeWidth={1.7} aria-hidden="true" />
              <span>{t("stream.evalAwaitingApproval", { timeout: totalTimeoutSec })}</span>
            </span>
          ) : isActivelyRunning ? (
            <span className="font-mono tabular-nums">
              {tool.name === "bash" ? "bash" : "execute"} · {formatDuration(totalElapsedMs)} /{" "}
              {totalTimeoutSec}s
            </span>
          ) : (
            <span className="font-mono tabular-nums">
              {t("code.lines", { count: outputLineCount })}
            </span>
          )}
          {(outputExceedsPreview || expandedOutput) && (
            <button
              type="button"
              data-testid="eval-output-expand"
              aria-expanded={expandedOutput}
              onClick={() => setExpandedOutput((v) => !v)}
              className="inline-flex h-5 cursor-pointer items-center gap-1 rounded px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] [transition-timing-function:var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-[var(--accent-ring)]"
            >
              {expandedOutput ? (
                <>
                  <ChevronUp className="size-3" strokeWidth={1.5} />
                  <span>{t("stream.collapseMessage")}</span>
                </>
              ) : (
                <>
                  <ChevronDown className="size-3" strokeWidth={1.5} />
                  <span>
                    {outputLineCount > OUTPUT_PREVIEW_MAX_LINES
                      ? t("stream.showAllLines", { count: outputLineCount })
                      : t("stream.expandMessage")}
                  </span>
                </>
              )}
            </button>
          )}
        </div>
      )}
    </>
  );

  if (embedded) {
    return (
      <div
        data-testid="eval-steps-card"
        data-embedded="true"
        data-open="true"
        className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)]"
      >
        {cardBody}
      </div>
    );
  }

  return (
    <div
      data-testid="eval-steps-card"
      data-open={isCardOpen ? "true" : "false"}
      className={cn(
        "overflow-hidden transition-[background-color,border-color] duration-[160ms] [transition-timing-function:var(--ease)]",
        isCardOpen
          ? "rounded-[12px] border border-[var(--border)] bg-[var(--code-bg)]"
          : "rounded-[8px] border border-transparent hover:bg-[var(--hover)]",
      )}
    >
      {/* Quiet single-row header: borderless when settled & collapsed, click to expand */}
      <div className="flex h-7 items-center justify-between gap-2 px-2">
        <button
          type="button"
          onClick={() => setUserToggledOpen(!isCardOpen)}
          aria-expanded={isCardOpen}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-[12px] text-[var(--fg-muted)] transition-colors duration-[120ms] [transition-timing-function:var(--ease)] hover:text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-[var(--accent-ring)]"
        >
          <span className="flex size-3.5 shrink-0 items-center justify-center text-[var(--fg-subtle)]">
            {isCardOpen ? (
              <ChevronDown className="size-3" strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <ChevronRight className="size-3" strokeWidth={1.5} aria-hidden="true" />
            )}
          </span>
          {!isActivelyRunning && !awaitingApproval && (
            <span className="flex shrink-0 items-center justify-center">
              {tool.status === "error" ? (
                <X className="size-3 text-[var(--danger)]" strokeWidth={1.85} aria-hidden="true" />
              ) : tool.status === "done" ? (
                <Check className="size-3 text-[var(--success)]/85" strokeWidth={1.85} aria-hidden="true" />
              ) : null}
            </span>
          )}
          {isActivelyRunning && (
            <span
              className="status-breathe size-1.5 shrink-0 rounded-full bg-[var(--brand)]"
              aria-hidden="true"
            />
          )}
          <span
            className={cn(
              "min-w-0 truncate",
              isActivelyRunning ? "font-medium text-[var(--fg)]" : "font-normal",
            )}
          >
            {title}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {isCardOpen && steps.length > STEPS_PREVIEW_MAX_ROWS && (
            <button
              type="button"
              aria-expanded={expandedSteps}
              onClick={() => setExpandedSteps((v) => !v)}
              className="inline-flex h-5 cursor-pointer items-center gap-0.5 rounded px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] [transition-timing-function:var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
            >
              {expandedSteps ? (
                <>
                  <ChevronUp className="size-3" strokeWidth={1.5} />
                  <span>{t("stream.collapseMessage")}</span>
                </>
              ) : (
                <>
                  <ChevronDown className="size-3" strokeWidth={1.5} />
                  <span>{steps.length}</span>
                </>
              )}
            </button>
          )}
          {steps.length > 0 && (
            <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
              {completedCount}/{steps.length}
              {!isActivelyRunning && !awaitingApproval && totalElapsedMs > 0
                ? ` · ${formatDuration(totalElapsedMs)}`
                : ""}
            </span>
          )}
          {isCardOpen && copyableSource && (
            <IconButton
              small
              label={
                copied
                  ? t("code.copied")
                  : t("stream.copy")
              }
              onClick={handleCopySource}
            >
              {copied ? (
                <Check className="size-3 text-[var(--success)]" strokeWidth={1.85} />
              ) : (
                <Copy className="size-3" strokeWidth={1.5} />
              )}
            </IconButton>
          )}
        </div>
      </div>

      {/* Collapsible body (auto-collapsed when settled, smooth 180ms disclosure) */}
      <div
        className="ui-disclosure"
        data-open={isCardOpen ? "true" : "false"}
        inert={!isCardOpen || undefined}
      >
        <div className="ui-disclosure-inner">{cardBody}</div>
      </div>
    </div>
  );
});
