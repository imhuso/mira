import { Minus, Plus } from "lucide-react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { AUTOPILOT_MIN_BATCH_SIZE } from "../../store/autopilot-store.ts";
import { Button } from "../ui/button.tsx";
import { Dialog, DialogFooter, DialogHeader } from "../ui/dialog.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Input } from "../ui/input.tsx";

/** The typed concurrency, or `undefined` when it is not a positive whole number. */
export function parseBatchSize(text: string): number | undefined {
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= AUTOPILOT_MIN_BATCH_SIZE ? value : undefined;
}

export function AutopilotBatchSizeInput({
  text,
  disabled,
  onTextChange,
  onStep,
  onCommit,
}: {
  readonly text: string;
  readonly disabled: boolean;
  readonly onTextChange: (text: string) => void;
  readonly onStep: (next: number) => void;
  /** Called on Enter and when the field loses focus. */
  readonly onCommit?: () => void;
}) {
  const { t } = useTranslation();
  const value = parseBatchSize(text);
  return (
    <div className="flex shrink-0 items-center gap-1">
      <IconButton
        label={t("autopilot.start.decrease")}
        size="icon-sm"
        className="touch-target"
        disabled={disabled || value === undefined || value <= AUTOPILOT_MIN_BATCH_SIZE}
        // Keeps focus in the field, so stepping does not also commit the typed value.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => value !== undefined && onStep(value - 1)}
      >
        <Minus strokeWidth={1.5} />
      </IconButton>
      <Input
        type="number"
        size="sm"
        tabular
        inputMode="numeric"
        min={AUTOPILOT_MIN_BATCH_SIZE}
        aria-label={t("autopilot.start.batchSize")}
        aria-invalid={value === undefined}
        value={text}
        disabled={disabled}
        onChange={(e) => onTextChange(e.target.value)}
        onBlur={onCommit}
        onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          // The warning takes focus at once; the same key press must not click its close button.
          e.preventDefault();
          onCommit?.();
        }}
        // The buttons beside the field already step it, so the native spinner is hidden.
        className="w-12 text-center [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      <IconButton
        label={t("autopilot.start.increase")}
        size="icon-sm"
        className="touch-target"
        disabled={disabled || value === undefined}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => value !== undefined && onStep(value + 1)}
      >
        <Plus strokeWidth={1.5} />
      </IconButton>
    </div>
  );
}

/** Warns about high concurrency; the user may always continue. */
export function AutopilotBatchSizeWarning({
  size,
  onConfirm,
  onCancel,
}: {
  /** Requested concurrency; `null` keeps the dialog closed. */
  readonly size: number | null;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation();
  const title = t("autopilot.batchSizeWarning.title");
  return (
    <Dialog
      open={size !== null}
      onClose={onCancel}
      ariaLabel={title}
      size="sm"
      layer="nested"
      testId="autopilot-batch-size-warning"
    >
      <DialogHeader
        onClose={onCancel}
        leading={
          <span className="truncate text-[13px] font-medium text-[var(--fg)]">{title}</span>
        }
      />
      <p className="px-4 pb-3 pt-1 text-[12.5px] leading-[19px] text-[var(--fg-muted)]">
        {t("autopilot.batchSizeWarning.description", { size: size ?? "" })}
      </p>
      <DialogFooter className="justify-end gap-2">
        <Button variant="ghost" className="touch-target" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button variant="primary" className="touch-target" onClick={onConfirm}>
          {t("autopilot.batchSizeWarning.confirm")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
