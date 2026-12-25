import type { OpenInTargetInfo } from "@mira/ui-api";
import { ChevronDown, FolderOpen, GitFork } from "lucide-react";
import { memo, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { isRemoteShell } from "../lib/core-client.ts";
import { useOpenInStore } from "../store/open-in-store.ts";
import { formatCompactPath } from "../store/projects-store.ts";
import { useSessionStore } from "../store/session-store.ts";
import {
  filterTargetsForKind,
  resolveOpenInTargetPath,
  type OpenInTargetKind,
} from "./open-in/OpenInAppIcon.tsx";
import {
  OpenInContextSubMenuBody,
  OpenInDropdownContent,
  OpenInDropdownSubMenuBody,
} from "./open-in/OpenInMenuContent.tsx";
import { ContextMenuSub, ContextMenuSubTrigger } from "./ui/context-menu.tsx";
import {
  DropdownMenu,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

export type OpenInVariant =
  | "topbar"
  | "split"
  | "inline"
  | "compact"
  | "icon"
  | "inline-path"
  | "dropdown-sub"
  | "context-sub";

export interface OpenInControlProps {
  readonly targetPath: string;
  /** Optional base directory when `targetPath` may be workspace-relative. */
  readonly cwd?: string | undefined;
  readonly targetKind?: OpenInTargetKind | undefined;
  readonly isWorktree?: boolean | undefined;
  readonly worktreeBranch?: string | undefined;
  /** Optional 1-based line number when opening a file in a supported editor. */
  readonly line?: number | undefined;
  readonly variant?: OpenInVariant | undefined;
  readonly fullWidth?: boolean | undefined;
  readonly iconSize?: "sm" | "md" | undefined;
  readonly displayLabel?: string | undefined;
  readonly triggerLabel?: string | undefined;
  readonly align?: "start" | "center" | "end" | undefined;
  readonly disabled?: boolean | undefined;
  readonly disabledTooltip?: string | undefined;
  readonly showCopyPath?: boolean | undefined;
  readonly onOpened?: (() => void) | undefined;
  readonly className?: string | undefined;
  readonly testId?: string | undefined;
}

/**
 * Single canonical global "Open in …" component across all Mira surfaces
 * (TopBar, Worktree popovers, Sidebar project & session menus, Code/Diff/Skill/Markdown
 * viewers, Settings file paths, Image lightbox, and Team Hub isolation bars).
 * Hidden in the remote shell: opening apps on the Mac screen is a desktop affordance.
 */
export const OpenInControl = memo(function OpenInControl(
  props: OpenInControlProps,
) {
  if (isRemoteShell()) return null;
  return <LocalOpenInControl {...props} />;
});

function LocalOpenInControl({
  targetPath,
  cwd,
  targetKind,
  isWorktree = false,
  worktreeBranch,
  line,
  variant = "topbar",
  fullWidth = false,
  iconSize = "sm",
  displayLabel,
  triggerLabel,
  align = "end",
  disabled = false,
  disabledTooltip,
  showCopyPath = true,
  onOpened,
  className,
  testId,
}: OpenInControlProps) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);

  const effectiveKind: OpenInTargetKind =
    targetKind ?? (isWorktree ? "worktree" : "project");
  const resolvedPath = useMemo(
    () => resolveOpenInTargetPath(targetPath, cwd),
    [targetPath, cwd],
  );

  const targets = useOpenInStore((s) => s.targets);
  const defaultAppId = useOpenInStore((s) => s.defaultAppId);
  const loaded = useOpenInStore((s) => s.loaded);
  const refresh = useOpenInStore((s) => s.refresh);
  const openPath = useOpenInStore((s) => s.openPath);
  const connectionState = useSessionStore((s) => s.connectionState);

  useEffect(() => {
    if (!loaded && connectionState === "connected") {
      void refresh(false);
    }
  }, [loaded, connectionState, refresh]);

  const effectiveTargets = useMemo(
    () => filterTargetsForKind(targets, effectiveKind),
    [targets, effectiveKind],
  );
  const activeTarget = useMemo(
    () =>
      effectiveTargets.find((item) => item.id === defaultAppId) ??
      effectiveTargets[0],
    [effectiveTargets, defaultAppId],
  );

  const compactPath = formatCompactPath(resolvedPath, 34);

  const primaryTooltip = disabled
    ? (disabledTooltip ?? t("openIn.pendingWorktreeHint"))
    : effectiveKind === "worktree"
      ? t("openIn.openWorktreeMenuTooltip", { path: compactPath })
      : effectiveKind === "file"
        ? t("openIn.openFileInTooltip", { path: compactPath })
        : t("openIn.openInMenuTooltip", { path: compactPath });

  const runOpenTarget = (item: OpenInTargetInfo | undefined, fromMenu: boolean) => {
    if (disabled || !resolvedPath) return;
    const isFileReveal =
      effectiveKind === "file" && item?.category === "file-manager";
    const shouldPersistDefault = fromMenu && effectiveKind !== "file";
    void openPath(resolvedPath, {
      ...(item ? { appId: item.id } : {}),
      ...(effectiveKind === "file" && line !== undefined ? { line } : {}),
      ...(isFileReveal ? { reveal: true } : {}),
      ...(shouldPersistDefault ? { setDefault: true } : {}),
    }).then((ok) => {
      if (ok) onOpened?.();
    });
  };

  if (variant === "dropdown-sub") {
    return (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={disabled || !resolvedPath}>
          {effectiveKind === "worktree" ? (
            <GitFork strokeWidth={1.5} />
          ) : (
            <FolderOpen strokeWidth={1.5} />
          )}
          <span className="flex-1 truncate">
            {triggerLabel ??
              (effectiveKind === "worktree"
                ? t("openIn.openWorktreeMenu")
                : t("openIn.menuLabel"))}
          </span>
        </DropdownMenuSubTrigger>
        <OpenInDropdownSubMenuBody
          targets={effectiveTargets}
          targetKind={effectiveKind}
          activeAppId={activeTarget?.id}
          onSelectTarget={(item) => runOpenTarget(item, true)}
        />
      </DropdownMenuSub>
    );
  }

  if (variant === "context-sub") {
    return (
      <ContextMenuSub>
        <ContextMenuSubTrigger disabled={disabled || !resolvedPath}>
          {effectiveKind === "worktree" ? (
            <GitFork strokeWidth={1.5} />
          ) : (
            <FolderOpen strokeWidth={1.5} />
          )}
          <span className="flex-1 truncate">
            {triggerLabel ??
              (effectiveKind === "worktree"
                ? t("openIn.openWorktreeMenu")
                : t("openIn.menuLabel"))}
          </span>
        </ContextMenuSubTrigger>
        <OpenInContextSubMenuBody
          targets={effectiveTargets}
          targetKind={effectiveKind}
          activeAppId={activeTarget?.id}
          onSelectTarget={(item) => runOpenTarget(item, true)}
        />
      </ContextMenuSub>
    );
  }

  const menuContent = (
    <OpenInDropdownContent
      resolvedPath={resolvedPath}
      targetKind={effectiveKind}
      line={line}
      worktreeBranch={worktreeBranch}
      targets={effectiveTargets}
      activeAppId={activeTarget?.id}
      align={align}
      showCopyPath={showCopyPath}
      onSelectTarget={(item) => runOpenTarget(item, true)}
    />
  );

  if (variant === "icon" || variant === "topbar") {
    const isTopbar = variant === "topbar";
    return (
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(next) => {
          if (!disabled && resolvedPath) setMenuOpen(next);
        }}
      >
        <DropdownMenuTrigger asChild disabled={disabled || !resolvedPath}>
          <IconButton
            small={!isTopbar && iconSize !== "md"}
            disabled={disabled || !resolvedPath}
            label={primaryTooltip}
            data-testid={testId}
            className={cn(
              isTopbar && "text-[var(--fg-subtle)] hover:text-[var(--fg)]",
              menuOpen && "bg-[var(--hover)] text-[var(--fg)]",
              className,
            )}
          >
            <FolderOpen className="size-3.5" strokeWidth={1.5} />
          </IconButton>
        </DropdownMenuTrigger>
        {menuContent}
      </DropdownMenu>
    );
  }

  if (variant === "inline-path") {
    const labelText = displayLabel ?? compactPath;
    return (
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(next) => {
          if (!disabled && resolvedPath) setMenuOpen(next);
        }}
      >
        <Tooltip content={primaryTooltip} side="bottom">
          <span className="inline-flex min-w-0 max-w-full">
            <DropdownMenuTrigger asChild disabled={disabled || !resolvedPath}>
              <button
                type="button"
                data-testid={testId}
                disabled={disabled || !resolvedPath}
                aria-label={primaryTooltip}
                className={cn(
                  "inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-[5px] px-1.5 py-0.5 font-mono text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:cursor-not-allowed disabled:opacity-45",
                  menuOpen && "bg-[var(--hover)] text-[var(--fg)]",
                  className,
                )}
              >
                <span className="truncate">{labelText}</span>
                <FolderOpen
                  className="size-3 shrink-0 opacity-75"
                  strokeWidth={1.5}
                />
              </button>
            </DropdownMenuTrigger>
          </span>
        </Tooltip>
        {menuContent}
      </DropdownMenu>
    );
  }

  if (variant === "compact") {
    return (
      <DropdownMenu
        open={menuOpen}
        onOpenChange={(next) => {
          if (!disabled && resolvedPath) setMenuOpen(next);
        }}
      >
        <Tooltip content={primaryTooltip} side="bottom">
          <span className="inline-flex">
            <DropdownMenuTrigger asChild disabled={disabled || !resolvedPath}>
              <button
                type="button"
                data-testid={testId}
                disabled={disabled || !resolvedPath}
                aria-label={primaryTooltip}
                className={cn(
                  "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-normal text-[var(--fg-subtle)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:cursor-not-allowed disabled:opacity-45",
                  menuOpen && "bg-[var(--hover)] text-[var(--fg)]",
                  className,
                )}
              >
                <FolderOpen
                  className="size-3 shrink-0 opacity-80"
                  strokeWidth={1.5}
                />
                <span>{triggerLabel ?? t("openIn.shortOpen")}</span>
                <ChevronDown
                  className={cn(
                    "size-2.5 shrink-0 opacity-70 transition-transform duration-[160ms] ease-[var(--ease)]",
                    menuOpen && "rotate-180",
                  )}
                  strokeWidth={1.5}
                />
              </button>
            </DropdownMenuTrigger>
          </span>
        </Tooltip>
        {menuContent}
      </DropdownMenu>
    );
  }

  const isFullWidth = fullWidth || variant === "inline";
  return (
    <DropdownMenu
      open={menuOpen}
      onOpenChange={(next) => {
        if (!disabled && resolvedPath) setMenuOpen(next);
      }}
    >
      <Tooltip content={primaryTooltip} side="bottom">
        <span className={cn("inline-flex", isFullWidth && "w-full")}>
          <DropdownMenuTrigger asChild disabled={disabled || !resolvedPath}>
            <button
              type="button"
              data-testid={testId}
              disabled={disabled || !resolvedPath}
              aria-label={primaryTooltip}
              className={cn(
                "inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-[7px] px-2 text-[12px] font-normal text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)] disabled:cursor-not-allowed disabled:opacity-45",
                isFullWidth && "w-full justify-center",
                menuOpen && "bg-[var(--hover)] text-[var(--fg)]",
                className,
              )}
            >
              <FolderOpen
                className="size-3.5 shrink-0 opacity-80"
                strokeWidth={1.5}
              />
              <span className="truncate">
                {triggerLabel ??
                  (effectiveKind === "worktree"
                    ? t("openIn.openWorktreeMenu")
                    : t("openIn.menuLabel"))}
              </span>
              <ChevronDown
                className={cn(
                  "size-3 shrink-0 opacity-70 transition-transform duration-[160ms] ease-[var(--ease)]",
                  menuOpen && "rotate-180",
                )}
                strokeWidth={1.5}
              />
            </button>
          </DropdownMenuTrigger>
        </span>
      </Tooltip>
      {menuContent}
    </DropdownMenu>
  );
}

export { OpenInControl as default };
