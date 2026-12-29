import {
  Bot,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  MessageCircleQuestion,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  APPROVAL_BLOCKING_OVERLAY_SELECTOR,
  type DecisionSurface,
} from "../../lib/approval-display.ts";
import { readAskDraft, saveAskDraft } from "../../lib/ask-drafts.ts";
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Kbd } from "../ui/tooltip.tsx";

export type AskFieldType = "single" | "multi" | "text" | "number" | "cards";

export interface AskFieldOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export interface AskFieldSpec {
  readonly name: string;
  readonly label: string;
  readonly type: AskFieldType;
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly defaultValue?: unknown;
  readonly options?: readonly AskFieldOption[];
  readonly allowCustom?: boolean;
  readonly min?: number;
  readonly max?: number;
}

export interface AskFormRequest {
  readonly askId: string;
  readonly sessionId: string;
  readonly title?: string;
  readonly description?: string;
  readonly html?: string;
  readonly fields: readonly AskFieldSpec[];
  readonly timeoutSeconds?: number;
  readonly expiresAt?: number;
  readonly sourceAgentName?: string;
  readonly sourceAgentRole?: string;
  readonly mcpSignIn?: { readonly server: string; readonly cwd?: string };
}

export const CUSTOM_OPTION_SENTINEL = "__mira_ask_custom__";

const ALLOWED_TAGS = new Set([
  "a",
  "p",
  "br",
  "strong",
  "b",
  "em",
  "i",
  "code",
  "pre",
  "ul",
  "ol",
  "li",
  "span",
  "div",
  "h3",
  "h4",
  "blockquote",
  "hr",
]);

const SAFE_LINK_HREF = /\shref\s*=\s*(?:"(https?:\/\/[^"\s<>]+)"|'(https?:\/\/[^'\s<>]+)')/i;

/** Client-side defense-in-depth allowlist HTML sanitizer (strips scripts, styles, and all attributes except `http(s)` `<a href>`). */
export function sanitizeAskHtmlClient(raw: string): string {
  const stripped = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, "")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "")
    .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, "")
    .replace(/<embed\b[^>]*>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  return stripped.replace(/<\/?([a-zA-Z0-9-]+)(?:\s[^>]*)?>/g, (match, tagRaw: string) => {
    const tag = tagRaw.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return "";
    if (match.startsWith("</")) return `</${tag}>`;
    if (tag === "a") {
      const m = SAFE_LINK_HREF.exec(match);
      const href = (m?.[1] ?? m?.[2])?.replaceAll("&", "&amp;");
      return href ? `<a href="${href}">` : "<a>";
    }
    return tag === "br" || tag === "hr" ? `<${tag} />` : `<${tag}>`;
  });
}

export function fieldAllowsCustom(field: AskFieldSpec): boolean {
  if (field.allowCustom === false) return false;
  return (
    (field.type === "single" || field.type === "multi" || field.type === "cards") &&
    Boolean(field.options && field.options.length > 0)
  );
}

export function isAskFieldValid(
  field: AskFieldSpec,
  value: unknown,
  customText: string,
): boolean {
  if (!field.required) return true;
  const trimmedCustom = customText.trim();
  if (field.type === "single" || field.type === "cards") {
    if (value === CUSTOM_OPTION_SENTINEL) {
      return trimmedCustom.length > 0;
    }
    return typeof value === "string" && value.trim().length > 0;
  }
  if (field.type === "multi") {
    const list = Array.isArray(value) ? (value as string[]) : [];
    const presetCount = list.filter((x) => x !== CUSTOM_OPTION_SENTINEL).length;
    const hasCustom = list.includes(CUSTOM_OPTION_SENTINEL) && trimmedCustom.length > 0;
    return presetCount > 0 || hasCustom;
  }
  if (field.type === "number") {
    return value !== "" && value !== undefined && value !== null && !Number.isNaN(Number(value));
  }
  return typeof value === "string" && value.trim().length > 0;
}

export function buildAskSubmissionAnswers(
  fields: readonly AskFieldSpec[],
  values: Readonly<Record<string, unknown>>,
  customTexts: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const val = values[field.name];
    const custom = (customTexts[field.name] ?? "").trim();
    if (field.type === "single" || field.type === "cards") {
      out[field.name] = val === CUSTOM_OPTION_SENTINEL ? custom : val;
    } else if (field.type === "multi") {
      const list = Array.isArray(val) ? (val as string[]) : [];
      const resolved = list.filter((x) => x !== CUSTOM_OPTION_SENTINEL);
      if (list.includes(CUSTOM_OPTION_SENTINEL) && custom.length > 0) {
        resolved.push(custom);
      }
      out[field.name] = resolved;
    } else {
      out[field.name] = val;
    }
  }
  return out;
}

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

function CardDeckField({
  field,
  value,
  onChange,
}: {
  readonly field: AskFieldSpec;
  readonly value: string;
  readonly onChange: (val: string) => void;
}) {
  const { t } = useTranslation();
  const options = field.options ?? [];
  const selectedIdx = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const [cursor, setCursor] = useState(selectedIdx);

  if (options.length === 0) return null;

  const current = options[cursor] ?? options[0]!;
  const step = (delta: number) => {
    const next = (cursor + delta + options.length) % options.length;
    setCursor(next);
    onChange(options[next]!.value);
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <IconButton
          small
          label={t("stream.previousCard")}
          onClick={() => step(-1)}
          className="touch-target shrink-0"
        >
          <ChevronLeft className="size-3.5" strokeWidth={1.5} />
        </IconButton>

        <button
          type="button"
          onClick={() => onChange(current.value)}
          aria-pressed={value === current.value}
          className={cn(
            "min-w-0 flex-1 cursor-pointer rounded-[9px] border px-3 py-2 text-left transition-colors duration-[120ms] [transition-timing-function:var(--ease)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
            value === current.value
              ? "border-[color-mix(in_srgb,var(--brand)_34%,var(--border))] bg-[color-mix(in_srgb,var(--brand)_8%,transparent)]"
              : "border-[var(--border)] bg-[var(--control-bg)]/55 hover:border-[var(--border-strong)] hover:bg-[var(--hover)]",
          )}
        >
          <div className="text-[12.5px] font-medium text-[var(--fg)]">{current.label}</div>
          {current.description && (
            <div className="mt-0.5 text-[11.5px] leading-[17px] text-[var(--fg-muted)]">
              {current.description}
            </div>
          )}
        </button>

        <IconButton
          small
          label={t("stream.nextCard")}
          onClick={() => step(1)}
          className="touch-target shrink-0"
        >
          <ChevronRight className="size-3.5" strokeWidth={1.5} />
        </IconButton>
      </div>
      <div className="text-center font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
        {cursor + 1} / {options.length}
      </div>
    </div>
  );
}

function AskCountdownBadge({ expiresAt }: { readonly expiresAt: number }) {
  const [remainingSeconds, setRemainingSeconds] = useState(() =>
    Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)),
  );

  useEffect(() => {
    const update = () => {
      setRemainingSeconds(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)));
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);

  const mins = Math.floor(remainingSeconds / 60);
  const secs = remainingSeconds % 60;
  const label = mins > 0 ? `${mins}:${String(secs).padStart(2, "0")}` : `${secs}s`;

  return (
    <span className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-[5px] border border-[var(--border)] bg-[var(--control-bg)] px-1.5 text-[11px] font-medium tabular-nums text-[var(--fg-muted)]">
      <Clock className="size-3 shrink-0" strokeWidth={1.65} />
      <span>{label}</span>
    </span>
  );
}

function StepNavigator({
  stepIndex,
  totalSteps,
  onPrev,
  onNext,
}: {
  readonly stepIndex: number;
  readonly totalSteps: number;
  readonly onPrev: () => void;
  readonly onNext: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="ask-step-nav"
      className="inline-flex shrink-0 items-center gap-0.5 rounded-[7px] border border-[var(--border)] bg-[var(--surface)] p-[2px]"
    >
      <button
        type="button"
        disabled={stepIndex <= 0}
        aria-label={t("stream.askPrevQuestion")}
        onClick={onPrev}
        className="touch-target inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--surface-raised)] hover:text-[var(--fg)] disabled:pointer-events-none disabled:opacity-35"
      >
        <ChevronLeft className="size-3" strokeWidth={1.7} />
      </button>
      <span className="min-w-[30px] px-1 text-center font-mono text-[11px] font-medium text-[var(--fg-muted)] tabular-nums select-none">
        {stepIndex + 1} / {totalSteps}
      </span>
      <button
        type="button"
        disabled={stepIndex >= totalSteps - 1}
        aria-label={t("stream.askNextQuestion")}
        onClick={onNext}
        className="touch-target inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--surface-raised)] hover:text-[var(--fg)] disabled:pointer-events-none disabled:opacity-35"
      >
        <ChevronRight className="size-3" strokeWidth={1.7} />
      </button>
    </div>
  );
}

const OPTION_ROW_BASE =
  "flex min-h-[34px] w-full items-start gap-2.5 rounded-[9px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-[120ms] [transition-timing-function:var(--ease)] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:py-3";
const OPTION_ROW_SELECTED =
  "bg-[color-mix(in_srgb,var(--brand)_8%,transparent)] ring-1 ring-inset ring-[color-mix(in_srgb,var(--brand)_22%,transparent)] text-[var(--fg)]";
const OPTION_ROW_IDLE = "text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)]";

const NUMBER_BADGE_BASE =
  "mt-[0.5px] inline-flex size-[19px] shrink-0 items-center justify-center rounded-[5px] border font-mono text-[10.5px] font-medium tabular-nums transition-colors duration-[120ms] [transition-timing-function:var(--ease)]";
const NUMBER_BADGE_SELECTED =
  "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)]";
const NUMBER_BADGE_IDLE =
  "border-[var(--border)] bg-[var(--surface)] text-[var(--fg-subtle)] shadow-[var(--shadow-control)]";

/**
 * Interactive stepped form card for blocking `ask` tool calls.
 * Shares Mira's docked decision-card visual language (`ApprovalCard`) with
 * numbered keyboard shortcuts (`1-9`), step navigation, and built-in
 * custom-input ("Other") support on every choice field.
 */
export const AskFormCard = memo(function AskFormCard({
  request,
  surface = "docked",
  onSubmit,
  onCancel,
}: {
  readonly request: AskFormRequest;
  readonly surface?: DecisionSurface;
  /** A rejection keeps the form open and shows the reason. */
  readonly onSubmit: (answers: Record<string, unknown>) => void | Promise<void>;
  readonly onCancel: () => void | Promise<void>;
}) {
  const { t } = useTranslation();
  const fields = request.fields;
  const totalSteps = fields.length;

  const [draft] = useState(() => readAskDraft(request.askId));
  const [stepIndex, setStepIndex] = useState(draft?.stepIndex ?? 0);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const customInputRef = useRef<HTMLInputElement>(null);

  const [initialState] = useState(() => {
    const valuesInit: Record<string, unknown> = {};
    const customInit: Record<string, string> = {};
    for (const f of fields) {
      customInit[f.name] = "";
      if (f.defaultValue !== undefined) {
        if (
          (f.type === "single" || f.type === "cards") &&
          typeof f.defaultValue === "string" &&
          f.options &&
          !f.options.some((o) => o.value === f.defaultValue) &&
          fieldAllowsCustom(f)
        ) {
          valuesInit[f.name] = CUSTOM_OPTION_SENTINEL;
          customInit[f.name] = f.defaultValue;
        } else {
          valuesInit[f.name] = f.defaultValue;
        }
      } else if (f.type === "multi") {
        valuesInit[f.name] = [];
      } else if ((f.type === "single" || f.type === "cards") && f.options?.[0]) {
        valuesInit[f.name] = f.options[0].value;
      } else {
        valuesInit[f.name] = "";
      }
    }
    return { valuesInit, customInit };
  });

  const [values, setValues] = useState<Record<string, unknown>>(
    draft?.values ?? initialState.valuesInit,
  );
  const [customTexts, setCustomTexts] = useState<Record<string, string>>(
    draft?.customTexts ?? initialState.customInit,
  );
  useEffect(() => {
    saveAskDraft(request.askId, { stepIndex, values, customTexts });
  }, [request.askId, stepIndex, values, customTexts]);

  const clampedStep = totalSteps > 0 ? Math.min(stepIndex, totalSteps - 1) : 0;
  const activeField = fields[clampedStep] ?? null;
  const isLastStep = totalSteps <= 1 || clampedStep >= totalSteps - 1;
  const safeHtml = request.html ? sanitizeAskHtmlClient(request.html) : null;
  const headingTitle =
    request.title || t("stream.askDefaultTitle");

  const goToStep = useCallback(
    (next: number) => {
      if (totalSteps === 0) return;
      const clamped = Math.max(0, Math.min(totalSteps - 1, next));
      setValidationError(null);
      setStepIndex(clamped);
    },
    [totalSteps],
  );

  const handleAdvanceOrSubmit = useCallback(async () => {
    if (submitting) return;
    if (activeField && !isLastStep) {
      if (
        !isAskFieldValid(
          activeField,
          values[activeField.name],
          customTexts[activeField.name] ?? "",
        )
      ) {
        setValidationError(
          t("stream.askRequiredHint"),
        );
        return;
      }
      goToStep(clampedStep + 1);
      return;
    }

    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      if (!isAskFieldValid(f, values[f.name], customTexts[f.name] ?? "")) {
        setStepIndex(i);
        setValidationError(
          t("stream.askRequiredHint"),
        );
        return;
      }
    }

    setValidationError(null);
    setSubmitting(true);
    try {
      await onSubmit(buildAskSubmissionAnswers(fields, values, customTexts));
    } catch (err) {
      setValidationError(formatUserError(err, t));
    } finally {
      setSubmitting(false);
    }
  }, [
    activeField,
    clampedStep,
    customTexts,
    fields,
    goToStep,
    isLastStep,
    onSubmit,
    submitting,
    t,
    values,
  ]);

  const handleCancel = useCallback(async () => {
    if (submitting) return;
    setValidationError(null);
    setSubmitting(true);
    try {
      await onCancel();
    } catch (err) {
      setValidationError(formatUserError(err, t));
    } finally {
      setSubmitting(false);
    }
  }, [onCancel, submitting, t]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void handleAdvanceOrSubmit();
  };

  useEffect(() => {
    if (surface !== "docked") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        submitting ||
        e.altKey
      ) {
        return;
      }
      const hasBlockingOverlay = Boolean(
        document.querySelector(APPROVAL_BLOCKING_OVERLAY_SELECTOR),
      );
      if (hasBlockingOverlay) return;

      const activeEl = document.activeElement;
      const insideCard = Boolean(
        formRef.current && activeEl && formRef.current.contains(activeEl),
      );
      const inEditable = isEditableElement(activeEl);
      const inInteractive = Boolean(
        activeEl?.closest(
          'button:not([role="radio"]):not([role="checkbox"]), a, [role="menuitem"], [role="tab"]',
        ),
      );

      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && (insideCard || !inEditable)) {
        e.preventDefault();
        void handleAdvanceOrSubmit();
        return;
      }
      if (e.metaKey || e.ctrlKey) return;

      if (e.key === "Escape") {
        if (inEditable && insideCard && activeEl instanceof HTMLElement) {
          e.preventDefault();
          activeEl.blur();
          return;
        }
        if (!inEditable) {
          e.preventDefault();
          void handleCancel();
        }
        return;
      }

      if (inEditable || inInteractive) return;

      if (e.key === "Enter") {
        e.preventDefault();
        void handleAdvanceOrSubmit();
        return;
      }

      if (!activeField) return;

      if (
        (activeField.type === "single" || activeField.type === "multi") &&
        activeField.options
      ) {
        const digit = Number(e.key);
        if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
          const opts = activeField.options;
          const allowCustom = fieldAllowsCustom(activeField);
          if (digit <= opts.length) {
            e.preventDefault();
            const chosen = opts[digit - 1]!;
            setValidationError(null);
            if (activeField.type === "single") {
              setValues((prev) => ({ ...prev, [activeField.name]: chosen.value }));
            } else {
              setValues((prev) => {
                const list = Array.isArray(prev[activeField.name])
                  ? (prev[activeField.name] as string[])
                  : [];
                const next = list.includes(chosen.value)
                  ? list.filter((x) => x !== chosen.value)
                  : [...list, chosen.value];
                return { ...prev, [activeField.name]: next };
              });
            }
            return;
          }
          if (allowCustom && digit === opts.length + 1) {
            e.preventDefault();
            setValidationError(null);
            if (activeField.type === "single") {
              setValues((prev) => ({ ...prev, [activeField.name]: CUSTOM_OPTION_SENTINEL }));
            } else {
              setValues((prev) => {
                const list = Array.isArray(prev[activeField.name])
                  ? (prev[activeField.name] as string[])
                  : [];
                const next = list.includes(CUSTOM_OPTION_SENTINEL)
                  ? list
                  : [...list, CUSTOM_OPTION_SENTINEL];
                return { ...prev, [activeField.name]: next };
              });
            }
            requestAnimationFrame(() => customInputRef.current?.focus());
            return;
          }
        }
      }

      if (totalSteps > 1 && activeField.type !== "cards") {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          goToStep(clampedStep - 1);
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          goToStep(clampedStep + 1);
          return;
        }
      }

      if (
        activeField.type === "single" &&
        activeField.options &&
        activeField.options.length > 0
      ) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const allowCustom = fieldAllowsCustom(activeField);
          const optionValues = [
            ...activeField.options.map((o) => o.value),
            ...(allowCustom ? [CUSTOM_OPTION_SENTINEL] : []),
          ];
          const curVal = values[activeField.name];
          const curIdx = typeof curVal === "string" ? optionValues.indexOf(curVal) : -1;
          const delta = e.key === "ArrowDown" ? 1 : -1;
          const nextIdx =
            curIdx === -1
              ? 0
              : (curIdx + delta + optionValues.length) % optionValues.length;
          const nextVal = optionValues[nextIdx]!;
          setValidationError(null);
          setValues((prev) => ({ ...prev, [activeField.name]: nextVal }));
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeField,
    clampedStep,
    goToStep,
    handleAdvanceOrSubmit,
    handleCancel,
    submitting,
    surface,
    totalSteps,
    values,
  ]);

  const activeVal = activeField ? values[activeField.name] : undefined;
  const activeCustomText = activeField ? (customTexts[activeField.name] ?? "") : "";
  const activeAllowCustom = activeField ? fieldAllowsCustom(activeField) : false;
  const activeOptionCount =
    activeField &&
    (activeField.type === "single" || activeField.type === "multi") &&
    activeField.options
      ? activeField.options.length + (activeAllowCustom ? 1 : 0)
      : 0;
  const progressPct = totalSteps > 1 ? ((clampedStep + 1) / totalSteps) * 100 : 0;
  const activeFieldLabel =
    activeField &&
    activeField.name === "choice" &&
    (activeField.label === "Choose how to proceed" ||
      activeField.label === "选择下一步")
      ? t("outcome.chooseNextStep")
      : (activeField?.label ?? "");

  return (
    <form
      ref={formRef}
      data-testid="ask-form-card"
      onSubmit={handleSubmit}
      className={
        surface === "sheet"
          ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          : "flex max-h-[min(75vh,640px)] min-w-0 flex-col overflow-hidden rounded-[16px] border border-[var(--border-strong)] bg-[var(--surface-raised)] shadow-[var(--shadow-composer)]"
      }
    >
      {/* Header aligned with ApprovalCard */}
      <div
        data-testid="ask-form-header"
        className="relative shrink-0 border-b border-[var(--border)] px-3.5 py-2.5"
      >
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span
              style={{
                background: "color-mix(in srgb, var(--brand) 10%, transparent)",
              }}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-[7px]"
            >
              <MessageCircleQuestion
                className="size-3.5 text-[var(--brand)]"
                strokeWidth={1.65}
              />
            </span>
            <span className="truncate text-[13px] font-medium tracking-[-0.012em] text-[var(--fg)]">
              {headingTitle}
            </span>
            {request.sourceAgentName && (
              <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--tone-agent)_12%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--fg)]">
                <Bot className="size-3 shrink-0 text-[var(--tone-agent)]" strokeWidth={1.5} />
                <span>{request.sourceAgentName}</span>
                {request.sourceAgentRole && (
                  <span className="text-[10.5px] font-normal text-[var(--fg-muted)]">
                    {request.sourceAgentRole}
                  </span>
                )}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {typeof request.expiresAt === "number" && (
              <AskCountdownBadge expiresAt={request.expiresAt} />
            )}
            {totalSteps > 1 && (
              <StepNavigator
                stepIndex={clampedStep}
                totalSteps={totalSteps}
                onPrev={() => goToStep(clampedStep - 1)}
                onNext={() => goToStep(clampedStep + 1)}
              />
            )}
          </div>
        </div>

        {totalSteps > 1 && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-[-1px] h-[1.5px] bg-transparent"
          >
            <div
              style={{ width: `${progressPct}%` }}
              className="h-full bg-[var(--brand)] transition-[width] duration-[180ms] [transition-timing-function:var(--ease)]"
            />
          </div>
        )}
      </div>

      {/* Scrollable description / HTML details region with clear visual boundary */}
      {(request.description || safeHtml) && (
        <div
          data-testid="ask-form-details"
          className={cn(
            "min-h-0 min-w-0 shrink overflow-y-auto overscroll-contain border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--surface)_45%,transparent)] px-3.5 py-2.5",
            activeField ? "max-h-[min(36vh,260px)]" : "max-h-[min(50vh,360px)]",
          )}
        >
          <div className="min-w-0 space-y-1.5">
            {request.description && (
              <p className="min-w-0 whitespace-pre-line break-words [overflow-wrap:anywhere] text-[12px] leading-[18.5px] text-[var(--fg-muted)]">
                {request.description}
              </p>
            )}
            {safeHtml && (
              <div
                data-testid="ask-form-html"
                className={cn(
                  "mira-prose min-w-0 max-w-full overflow-x-hidden break-words [overflow-wrap:anywhere] text-[12px] leading-[18.5px] text-[var(--fg-muted)]",
                  "[&_a]:text-[var(--accent)] [&_a]:underline",
                  "[&_h3]:mt-2.5 [&_h3]:mb-1 [&_h3]:text-[13px] [&_h3]:font-medium [&_h3]:leading-[19px]",
                  "[&_h4]:mt-2 [&_h4]:mb-1 [&_h4]:text-[12.5px] [&_h4]:font-medium [&_h4]:leading-[18px]",
                  "[&_hr]:my-2.5 [&_hr]:border-0 [&_hr]:border-t [&_hr]:border-[var(--border)]",
                  "[&_pre]:my-2 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:rounded-[8px] [&_pre]:border [&_pre]:border-[var(--border)] [&_pre]:bg-[var(--code-bg)] [&_pre]:px-2.5 [&_pre]:py-2 [&_pre]:font-mono [&_pre]:text-[11.5px] [&_pre]:leading-[17px] [&_pre]:text-[var(--fg)]",
                  "[&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-inherit [&_pre_code]:whitespace-pre",
                  "[&_:not(pre)>code]:break-all [&_:not(pre)>code]:[overflow-wrap:anywhere]",
                )}
                // Allowlist-sanitized HTML (no scripts or styles; only http(s) <a href> attributes survive)
                dangerouslySetInnerHTML={{ __html: safeHtml }}
                onClick={(e) => {
                  const anchor = (e.target as HTMLElement).closest("a");
                  const href = anchor?.getAttribute("href");
                  if (!href) return;
                  e.preventDefault();
                  void openExternalUrl(href);
                }}
              />
            )}
          </div>
        </div>
      )}

      {/* Active question step */}
      {activeField && (
        <div
          key={activeField.name}
          data-testid="ask-form-body"
          className="ui-fade-in min-h-0 min-w-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-3.5 py-3"
        >
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor={
                activeField.type === "text" || activeField.type === "number"
                  ? `ask-${request.askId}-${activeField.name}`
                  : undefined
              }
              className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]"
            >
              <span className="min-w-0">{activeFieldLabel}</span>
              {activeField.required && (
                <span className="shrink-0 text-[var(--danger)]">*</span>
              )}
              {activeField.type === "multi" && (
                <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-subtle)]">
                  {t("stream.askMultiHint")}
                </span>
              )}
            </label>
          </div>

          {activeField.type === "text" && (
            <input
              id={`ask-${request.askId}-${activeField.name}`}
              type="text"
              required={activeField.required}
              placeholder={activeField.placeholder}
              value={typeof activeVal === "string" ? activeVal : ""}
              onChange={(e) => {
                setValidationError(null);
                setValues((prev) => ({ ...prev, [activeField.name]: e.target.value }));
              }}
              className="ui-input w-full"
            />
          )}

          {activeField.type === "number" && (
            <input
              id={`ask-${request.askId}-${activeField.name}`}
              type="number"
              required={activeField.required}
              min={activeField.min}
              max={activeField.max}
              placeholder={activeField.placeholder}
              value={activeVal === undefined || activeVal === null ? "" : String(activeVal)}
              onChange={(e) => {
                setValidationError(null);
                const num = e.target.value === "" ? "" : Number(e.target.value);
                setValues((prev) => ({ ...prev, [activeField.name]: num }));
              }}
              className="ui-input w-full font-mono tabular-nums"
            />
          )}

          {activeField.type === "single" && activeField.options && (
            <div role="radiogroup" aria-label={activeFieldLabel} className="space-y-1">
              {activeField.options.map((opt, optIdx) => {
                const checked = activeVal === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    onClick={() => {
                      setValidationError(null);
                      setValues((prev) => ({
                        ...prev,
                        [activeField.name]: opt.value,
                      }));
                    }}
                    className={cn(
                      OPTION_ROW_BASE,
                      "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]",
                      checked ? OPTION_ROW_SELECTED : OPTION_ROW_IDLE,
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        NUMBER_BADGE_BASE,
                        checked ? NUMBER_BADGE_SELECTED : NUMBER_BADGE_IDLE,
                      )}
                    >
                      {optIdx + 1}
                    </span>
                    <span className="min-w-0 flex-1 leading-[19px]">
                      <span className="font-medium text-[var(--fg)]">{opt.label}</span>
                      {opt.description && (
                        <span className="ml-1.5 text-[11.5px] text-[var(--fg-subtle)]">
                          — {opt.description}
                        </span>
                      )}
                    </span>
                    <Check
                      aria-hidden="true"
                      className={cn(
                        "mt-[2px] size-3.5 shrink-0 text-[var(--brand)] transition-opacity duration-[120ms]",
                        checked ? "opacity-100" : "opacity-0",
                      )}
                      strokeWidth={2.2}
                    />
                  </button>
                );
              })}

              {activeAllowCustom && (
                <div className="pt-1 border-t border-[var(--border)]">
                  <div
                    role="radio"
                    aria-checked={activeVal === CUSTOM_OPTION_SENTINEL}
                    tabIndex={-1}
                    onClick={() => {
                      setValidationError(null);
                      setValues((prev) => ({
                        ...prev,
                        [activeField.name]: CUSTOM_OPTION_SENTINEL,
                      }));
                      customInputRef.current?.focus();
                    }}
                    className={cn(
                      OPTION_ROW_BASE,
                      "cursor-text focus-within:ring-2 focus-within:ring-inset focus-within:ring-[var(--accent-soft)]",
                      activeVal === CUSTOM_OPTION_SENTINEL
                        ? OPTION_ROW_SELECTED
                        : OPTION_ROW_IDLE,
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        NUMBER_BADGE_BASE,
                        activeVal === CUSTOM_OPTION_SENTINEL
                          ? NUMBER_BADGE_SELECTED
                          : NUMBER_BADGE_IDLE,
                      )}
                    >
                      {activeField.options.length + 1}
                    </span>
                    <input
                      ref={customInputRef}
                      data-testid="ask-custom-input"
                      type="text"
                      aria-label={t("stream.askOtherLabel")}
                      placeholder={t("stream.askOtherPlaceholder")}
                      value={activeCustomText}
                      onFocus={() => {
                        setValidationError(null);
                        setValues((prev) => ({
                          ...prev,
                          [activeField.name]: CUSTOM_OPTION_SENTINEL,
                        }));
                      }}
                      onChange={(e) => {
                        const text = e.target.value;
                        setValidationError(null);
                        setCustomTexts((prev) => ({ ...prev, [activeField.name]: text }));
                        setValues((prev) => ({
                          ...prev,
                          [activeField.name]: CUSTOM_OPTION_SENTINEL,
                        }));
                      }}
                      className="min-w-0 flex-1 bg-transparent text-[12.5px] leading-[19px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                    />
                    <Check
                      aria-hidden="true"
                      className={cn(
                        "mt-[2px] size-3.5 shrink-0 text-[var(--brand)] transition-opacity duration-[120ms]",
                        activeVal === CUSTOM_OPTION_SENTINEL ? "opacity-100" : "opacity-0",
                      )}
                      strokeWidth={2.2}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {activeField.type === "multi" && activeField.options && (
            <div role="group" aria-label={activeField.label} className="space-y-1">
              {activeField.options.map((opt, optIdx) => {
                const list = Array.isArray(activeVal) ? (activeVal as string[]) : [];
                const checked = list.includes(opt.value);
                const toggle = () => {
                  setValidationError(null);
                  const next = checked
                    ? list.filter((x) => x !== opt.value)
                    : [...list, opt.value];
                  setValues((prev) => ({ ...prev, [activeField.name]: next }));
                };
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    onClick={toggle}
                    className={cn(
                      OPTION_ROW_BASE,
                      "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-soft)]",
                      checked ? OPTION_ROW_SELECTED : OPTION_ROW_IDLE,
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        NUMBER_BADGE_BASE,
                        checked ? NUMBER_BADGE_SELECTED : NUMBER_BADGE_IDLE,
                      )}
                    >
                      {optIdx + 1}
                    </span>
                    <span className="min-w-0 flex-1 leading-[19px]">
                      <span className="font-medium text-[var(--fg)]">{opt.label}</span>
                      {opt.description && (
                        <span className="ml-1.5 text-[11.5px] text-[var(--fg-subtle)]">
                          — {opt.description}
                        </span>
                      )}
                    </span>
                    <Check
                      aria-hidden="true"
                      className={cn(
                        "mt-[2px] size-3.5 shrink-0 text-[var(--brand)] transition-opacity duration-[120ms]",
                        checked ? "opacity-100" : "opacity-0",
                      )}
                      strokeWidth={2.2}
                    />
                  </button>
                );
              })}

              {activeAllowCustom &&
                (() => {
                  const list = Array.isArray(activeVal) ? (activeVal as string[]) : [];
                  const checked = list.includes(CUSTOM_OPTION_SENTINEL);
                  const setCustomChecked = (enable: boolean) => {
                    setValues((prev) => {
                      const prevList = Array.isArray(prev[activeField.name])
                        ? (prev[activeField.name] as string[])
                        : [];
                      const has = prevList.includes(CUSTOM_OPTION_SENTINEL);
                      if (enable && !has) {
                        return {
                          ...prev,
                          [activeField.name]: [...prevList, CUSTOM_OPTION_SENTINEL],
                        };
                      }
                      if (!enable && has) {
                        return {
                          ...prev,
                          [activeField.name]: prevList.filter(
                            (x) => x !== CUSTOM_OPTION_SENTINEL,
                          ),
                        };
                      }
                      return prev;
                    });
                  };
                  return (
                    <div className="pt-1 border-t border-[var(--border)]">
                      <div
                        role="checkbox"
                        aria-checked={checked}
                        tabIndex={-1}
                        onClick={() => {
                          setValidationError(null);
                          if (!checked) setCustomChecked(true);
                          customInputRef.current?.focus();
                        }}
                        className={cn(
                          OPTION_ROW_BASE,
                          "cursor-text focus-within:ring-2 focus-within:ring-inset focus-within:ring-[var(--accent-soft)]",
                          checked ? OPTION_ROW_SELECTED : OPTION_ROW_IDLE,
                        )}
                      >
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={t("stream.askOtherLabel")}
                          onClick={(e) => {
                            e.stopPropagation();
                            setValidationError(null);
                            setCustomChecked(!checked);
                            if (!checked) {
                              requestAnimationFrame(() => customInputRef.current?.focus());
                            }
                          }}
                          className={cn(
                            NUMBER_BADGE_BASE,
                            "cursor-pointer",
                            checked ? NUMBER_BADGE_SELECTED : NUMBER_BADGE_IDLE,
                          )}
                        >
                          {activeField.options.length + 1}
                        </button>
                        <input
                          ref={customInputRef}
                          data-testid="ask-custom-input"
                          type="text"
                          aria-label={t("stream.askOtherLabel")}
                          placeholder={t("stream.askOtherPlaceholder")}
                          value={activeCustomText}
                          onChange={(e) => {
                            const text = e.target.value;
                            setValidationError(null);
                            setCustomTexts((prev) => ({
                              ...prev,
                              [activeField.name]: text,
                            }));
                            setCustomChecked(text.trim().length > 0);
                          }}
                          className="min-w-0 flex-1 bg-transparent text-[12.5px] leading-[19px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                        />
                        <Check
                          aria-hidden="true"
                          className={cn(
                            "mt-[2px] size-3.5 shrink-0 text-[var(--brand)] transition-opacity duration-[120ms]",
                            checked ? "opacity-100" : "opacity-0",
                          )}
                          strokeWidth={2.2}
                        />
                      </div>
                    </div>
                  );
                })()}
            </div>
          )}

          {activeField.type === "cards" && (
            <div className="space-y-2">
              <CardDeckField
                field={activeField}
                value={typeof activeVal === "string" ? activeVal : ""}
                onChange={(nextVal) => {
                  setValidationError(null);
                  setValues((prev) => ({ ...prev, [activeField.name]: nextVal }));
                }}
              />
              {activeAllowCustom && (
                <div className="pt-1 border-t border-[var(--border)]">
                  <div
                    onClick={() => {
                      setValidationError(null);
                      setValues((prev) => ({
                        ...prev,
                        [activeField.name]: CUSTOM_OPTION_SENTINEL,
                      }));
                      customInputRef.current?.focus();
                    }}
                    className={cn(
                      OPTION_ROW_BASE,
                      "cursor-text focus-within:ring-2 focus-within:ring-inset focus-within:ring-[var(--accent-soft)]",
                      activeVal === CUSTOM_OPTION_SENTINEL
                        ? OPTION_ROW_SELECTED
                        : OPTION_ROW_IDLE,
                    )}
                  >
                    <input
                      ref={customInputRef}
                      data-testid="ask-custom-input"
                      type="text"
                      aria-label={t("stream.askOtherLabel")}
                      placeholder={t("stream.askOtherPlaceholder")}
                      value={activeCustomText}
                      onFocus={() => {
                        setValidationError(null);
                        setValues((prev) => ({
                          ...prev,
                          [activeField.name]: CUSTOM_OPTION_SENTINEL,
                        }));
                      }}
                      onChange={(e) => {
                        const text = e.target.value;
                        setValidationError(null);
                        setCustomTexts((prev) => ({ ...prev, [activeField.name]: text }));
                        setValues((prev) => ({
                          ...prev,
                          [activeField.name]: CUSTOM_OPTION_SENTINEL,
                        }));
                      }}
                      className="min-w-0 flex-1 bg-transparent text-[12.5px] leading-[19px] text-[var(--fg)] placeholder:text-[var(--fg-subtle)] focus:outline-none"
                    />
                    <Check
                      aria-hidden="true"
                      className={cn(
                        "mt-[2px] size-3.5 shrink-0 text-[var(--brand)] transition-opacity duration-[120ms]",
                        activeVal === CUSTOM_OPTION_SENTINEL ? "opacity-100" : "opacity-0",
                      )}
                      strokeWidth={2.2}
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Unified action bar matching ApprovalCard */}
      <div
        data-testid="ask-form-footer"
        className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-3 py-2"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => void handleCancel()}
            className="touch-target px-2"
          >
            <span>{t("common.cancel")}</span>
            {surface === "docked" && <Kbd className="ml-0.5 opacity-75">Esc</Kbd>}
          </Button>
          {validationError ? (
            <span role="alert" className="min-w-0 text-[11.5px] text-[var(--danger)]">
              {validationError}
            </span>
          ) : surface === "docked" && activeOptionCount > 0 ? (
            <span className="hidden truncate text-[11px] text-[var(--fg-subtle)] sm:inline">
              {t("stream.askShortcutKeys", { max: Math.min(9, activeOptionCount) })}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {totalSteps > 1 && clampedStep > 0 && (
            <Button
              variant="secondary"
              size="sm"
              className="touch-target"
              disabled={submitting}
              onClick={() => goToStep(clampedStep - 1)}
            >
              {t("stream.askBack")}
            </Button>
          )}
          <Button
            type="submit"
            variant="brand"
            size="sm"
            disabled={submitting}
            className="touch-target px-3"
          >
            <span>
              {isLastStep
                ? t("common.submit")
                : t("stream.askNext")}
            </span>
            {surface === "docked" && <Kbd className="ml-0.5 text-current opacity-80">{formatKeybindingDisplay("Enter")}</Kbd>}
          </Button>
        </div>
      </div>
    </form>
  );
});
