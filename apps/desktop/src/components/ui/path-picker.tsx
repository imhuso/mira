import { FileCode2, Folder, FolderOpen, RotateCcw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { pickDirectoryPath, pickFilePaths } from "../../lib/worktree-client.ts";
import { Button } from "./button.tsx";
import { IconButton } from "./icon-button.tsx";
import { Tooltip } from "./tooltip.tsx";

export interface PathPickerProps {
  readonly kind?: "folder" | "file";
  readonly value: string;
  readonly placeholder: string;
  readonly browseLabel?: string;
  readonly resetLabel?: string;
  readonly defaultDir?: string;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly onChange: (pickedPath: string) => void;
  readonly onReset?: () => void;
  readonly className?: string;
}

function shortenHome(rawPath: string): string {
  return rawPath.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

/**
 * Native OS directory / file selector control:
 * Replaces manual path text inputs so users always pick valid paths via the native dialog.
 */
export function PathPicker({
  kind = "folder",
  value,
  placeholder,
  browseLabel,
  resetLabel,
  defaultDir,
  disabled = false,
  ariaLabel,
  onChange,
  onReset,
  className,
}: PathPickerProps) {
  const { t } = useTranslation();
  const [picking, setPicking] = useState(false);

  const hasValue = value.trim().length > 0;
  const displayText = hasValue ? shortenHome(value) : placeholder;
  const Icon = kind === "file" ? FileCode2 : Folder;

  const triggerPick = async () => {
    if (disabled || picking) return;
    setPicking(true);
    try {
      if (kind === "file") {
        const files = await pickFilePaths(defaultDir);
        const first = files[0];
        if (first) onChange(first);
      } else {
        const folder = await pickDirectoryPath();
        if (folder) onChange(folder);
      }
    } finally {
      setPicking(false);
    }
  };

  const actionText =
    browseLabel ??
    (kind === "file"
      ? t("pathPicker.chooseFile")
      : t("pathPicker.chooseFolder"));

  return (
    <div className={cn("flex items-center gap-2", className)}>
      <Tooltip content={hasValue ? value : placeholder} side="top">
        <button
          type="button"
          disabled={disabled || picking}
          aria-label={ariaLabel ?? actionText}
          onClick={() => void triggerPick()}
          className={cn(
            "flex h-[30px] min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[7.5px] border border-[var(--border)] bg-[var(--control-bg)] px-2.5 text-left shadow-[var(--shadow-field)] transition-[border-color,background-color] duration-[120ms] hover:border-[var(--border-strong)] hover:bg-[var(--surface-raised)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)] disabled:cursor-not-allowed disabled:opacity-50",
          )}
        >
          <Icon
            className={cn(
              "size-3.5 shrink-0",
              hasValue ? "text-[var(--fg-muted)]" : "text-[var(--fg-subtle)]",
            )}
            strokeWidth={1.5}
          />
          <span
            className={cn(
              "min-w-0 flex-1 truncate font-mono text-[11.5px]",
              hasValue ? "text-[var(--fg)]" : "text-[var(--fg-subtle)]",
            )}
          >
            {displayText}
          </span>
        </button>
      </Tooltip>

      {hasValue && onReset && (
        <IconButton
          label={resetLabel ?? t("pathPicker.reset")}
          disabled={disabled || picking}
          onClick={onReset}
        >
          <RotateCcw className="size-3.5" strokeWidth={1.5} />
        </IconButton>
      )}

      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={disabled || picking}
        onClick={() => void triggerPick()}
        className="shrink-0"
      >
        <FolderOpen className="size-3.5" strokeWidth={1.5} />
        <span>{actionText}</span>
      </Button>
    </div>
  );
}
