import {
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Eye,
  Lock,
  Settings,
  Shield,
  ShieldAlert,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { formatKeybindingDisplay, matchesKeybindingEvent } from "../lib/keybindings.ts";
import { requestComposerFocus } from "../lib/composer-focus.ts";
import { formatUserError } from "../lib/humanize-error.ts";
import { useIsCoarsePointer } from "../lib/layout-mode.ts";
import {
  nextPermissionCycleKey,
  switchSessionPermission,
  type PermissionState,
  type PermissionTarget,
} from "../lib/permission-switch.ts";
import { useKeybindingsStore } from "../store/keybindings-store.ts";
import { getCoreClient, isDraftSessionId, useSessionStore } from "../store/session-store.ts";
import { useSettingsStore } from "../store/settings-store.ts";
import { toast } from "../store/toast-store.ts";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { Tooltip } from "./ui/tooltip.tsx";

export type PermissionMode = "review" | "default" | "auto" | "turbo";
export type PermissionSource = "settings" | "session";

export const PERMISSION_MODES: readonly {
  readonly id: PermissionMode;
  readonly labelKey: string;
  readonly descKey: string;
  readonly icon: typeof Shield;
  readonly colorVar: string;
}[] = [
  {
    id: "review",
    labelKey: "permissions.modes.review.label",
    descKey: "permissions.modes.review.description",
    icon: Eye,
    colorVar: "var(--tone-read)",
  },
  {
    id: "default",
    labelKey: "permissions.modes.default.label",
    descKey: "permissions.modes.default.description",
    icon: Lock,
    colorVar: "var(--fg-muted)",
  },
  {
    id: "auto",
    labelKey: "permissions.modes.auto.label",
    descKey: "permissions.modes.auto.description",
    icon: Shield,
    colorVar: "var(--tone-bash)",
  },
  {
    id: "turbo",
    labelKey: "permissions.modes.turbo.label",
    descKey: "permissions.modes.turbo.description",
    icon: ShieldAlert,
    colorVar: "var(--warning)",
  },
];

export const PERMISSION_MODE_CHANGED_EVENT = "mira:permission-mode-changed";

function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "review" || value === "default" || value === "auto" || value === "turbo";
}

function isFixtureMode(): boolean {
  return (
    import.meta.env.DEV &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("fixture") === "demo"
  );
}

function isRealSessionId(id: string | null): id is string {
  return Boolean(id && !isDraftSessionId(id));
}

const SWITCH_TOAST_MS = 6000;
const MODAL_SELECTOR = '[data-blocking-overlay="true"], [role="dialog"], [role="alertdialog"]';

/** The session on screen right now, or `null` for a draft. */
function currentRealSessionId(): string | null {
  const id = useSessionStore.getState().activeSessionId;
  return isRealSessionId(id) ? id : null;
}

export interface PermissionPickerProps {
  /** Controlled permission mode (for launch / settings forms). */
  readonly value?: PermissionMode;
  /** Controlled change handler. */
  readonly onChange?: (mode: PermissionMode) => void;
  /** Trigger visual style: "ghost" capsule (Composer) or bordered "select" (Forms & Settings). */
  readonly triggerVariant?: "ghost" | "select";
  /** Stretch bordered select trigger to 100% container width. */
  readonly fullWidth?: boolean;
  readonly side?: "top" | "bottom";
  readonly align?: "start" | "end";
  /** Disable opening/changing the picker (e.g. read-only remote setting). */
  readonly disabled?: boolean;
}

/**
 * Unified permission mode selector: displays the active permission mode
 * with semantic icon and opens a rich popover menu for switching between
 * review, default, auto, and turbo across Composer, Launch dialogs, and Settings.
 */
export const PermissionPicker = memo(function PermissionPicker({
  value,
  onChange,
  triggerVariant = "ghost",
  fullWidth = false,
  side = "top",
  align = "end",
  disabled = false,
}: PermissionPickerProps = {}) {
  const { t } = useTranslation();
  const isControlled = onChange !== undefined;
  const isCoarsePointer = useIsCoarsePointer();
  const connectionState = useSessionStore((s) => s.connectionState);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId
      ? (s.sessionsById[s.activeSessionId] ??
        s.sessions.find((x) => x.id === s.activeSessionId))
      : undefined,
  );
  const runtimes = useSessionStore((s) => s.runtimes);
  const globalCapabilities = useSessionStore((s) => s.capabilities);
  const pendingPermissionMode = useSessionStore((s) => s.pendingPermissionMode);
  const setPendingPermissionMode = useSessionStore((s) => s.setPendingPermissionMode);

  const sessionRuntimeCaps = activeSession?.runtimeId
    ? (runtimes.find((r) => r.id === activeSession.runtimeId)?.capabilities ?? globalCapabilities)
    : globalCapabilities;
  const supportedPermissionModes = sessionRuntimeCaps?.permissionModes;

  const [open, setOpen] = useState(false);
  const [settingsMode, setSettingsMode] = useState<PermissionMode>("default");
  const [mode, setMode] = useState<PermissionMode>("default");
  const [source, setSource] = useState<PermissionSource>("settings");
  const [draftPlanOn, setDraftPlanOn] = useState(false);
  const pendingModeRef = useRef<PermissionMode | null>(null);
  const pendingPlanRef = useRef(false);
  const suppressComposerFocusRef = useRef(false);
  /** Plan choice shown while Core is still applying it. */
  const [planOverride, setPlanOverride] = useState<{
    readonly sessionId: string;
    readonly on: boolean;
    readonly token: number;
  } | null>(null);
  const requestSeqRef = useRef(0);
  /** Newest request per session, keyed `plan:<id>` / `mode:<id>`. */
  const latestRequestRef = useRef(new Map<string, { token: number; settled: boolean }>());
  const applyToSessionRef = useRef<
    ((sessionId: string, from: PermissionState, target: PermissionTarget) => void) | null
  >(null);
  const cycleBinding = useKeybindingsStore((s) => s.bindings.cyclePermission);
  const openSettings = useSettingsStore((s) => s.openSettings);

  const sessionMode = activeSession?.permissionMode;
  const sessionPlanState = activeSession?.planState ?? "off";
  const isPlanActive =
    !isControlled &&
    (planOverride && planOverride.sessionId === activeSessionId
      ? planOverride.on
      : isRealSessionId(activeSessionId)
        ? sessionPlanState === "planning" || sessionPlanState === "awaiting_approval"
        : draftPlanOn);

  // Sync draft-level pending permission mode from store (and reset when starting a fresh thread).
  useEffect(() => {
    if (isRealSessionId(activeSessionId)) return;
    pendingModeRef.current = pendingPermissionMode;
    if (pendingPermissionMode) {
      setMode(pendingPermissionMode);
      setSource("session");
    } else {
      setMode(settingsMode);
      setSource("settings");
    }
  }, [activeSessionId, pendingPermissionMode, settingsMode]);

  // Sync global setting updates from SettingsModal.
  useEffect(() => {
    const onSettingsChanged = (e: Event) => {
      const next = (e as CustomEvent<PermissionMode>).detail;
      if (!isPermissionMode(next)) return;
      setSettingsMode(next);
      setMode((prev) => (source === "settings" ? next : prev));
    };
    window.addEventListener(PERMISSION_MODE_CHANGED_EVENT, onSettingsChanged);
    return () => {
      window.removeEventListener(PERMISSION_MODE_CHANGED_EVENT, onSettingsChanged);
    };
  }, [source]);

  // Load global default permissionMode from Core config.
  useEffect(() => {
    if (isFixtureMode() || connectionState !== "connected") return;
    let cancelled = false;
    void getCoreClient()
      .query<{ key: string }, { value?: unknown } | unknown>({
        name: "config.get",
        params: { key: "permissionMode" },
      })
      .then((res) => {
        if (cancelled) return;
        const raw =
          res && typeof res === "object" && "value" in res
            ? (res as { value?: unknown }).value
            : res;
        if (isPermissionMode(raw)) {
          setSettingsMode(raw);
          if (!isRealSessionId(activeSessionId) && !pendingModeRef.current) {
            setMode(raw);
            setSource("settings");
          }
        }
      })
      .catch(() => {
        // Backend may not expose permissionMode config yet; keep default.
      });
    return () => {
      cancelled = true;
    };
  }, [connectionState, activeSessionId]);

  // Sync with active session's permission mode, or apply pending selection on session creation.
  useEffect(() => {
    if (isControlled || isFixtureMode() || connectionState !== "connected") return;
    if (!isRealSessionId(activeSessionId)) {
      if (!pendingModeRef.current) {
        setMode(settingsMode);
        setSource("settings");
      }
      return;
    }

    const pending = pendingModeRef.current;
    const pendingPlan = pendingPlanRef.current;
    if (pending || pendingPlan) {
      pendingModeRef.current = null;
      pendingPlanRef.current = false;
      setDraftPlanOn(false);
      applyToSessionRef.current?.(
        activeSessionId,
        {
          plan: false,
          mode: sessionMode ?? settingsMode,
          source: pending ? "session" : "settings",
        },
        { plan: pendingPlan, ...(pending ? { mode: pending } : {}) },
      );
    }
    if (pending) return;

    const modeRequest = () => latestRequestRef.current.get(`mode:${activeSessionId}`);
    const tokenBefore = modeRequest()?.token;
    const isOutdated = () => {
      const latest = modeRequest();
      return latest !== undefined && (!latest.settled || latest.token !== tokenBefore);
    };
    if (sessionMode && !isOutdated()) setMode(sessionMode);

    let cancelled = false;
    void getCoreClient()
      .query<{ sessionId: string }, { permissionMode?: unknown; permissionSource?: unknown }>({
        name: "session.get",
        params: { sessionId: activeSessionId },
      })
      .then((res) => {
        if (cancelled || isOutdated()) return;
        if (isPermissionMode(res?.permissionMode)) {
          setMode(res.permissionMode);
          setSource(res.permissionSource === "session" ? "session" : "settings");
        } else {
          setMode(settingsMode);
          setSource("settings");
        }
      })
      .catch(() => {
        if (cancelled || isOutdated() || sessionMode) return;
        setMode(settingsMode);
        setSource("settings");
      });

    return () => {
      cancelled = true;
    };
  }, [activeSessionId, connectionState, isControlled, sessionMode, settingsMode]);

  const effectiveMode: PermissionMode = isControlled
    ? value && isPermissionMode(value)
      ? value
      : settingsMode
    : mode;

  // Each toast gets its own id: reusing one would let the exit of the old toast remove the new one.
  const switchToastRef = useRef<string | null>(null);
  const dismissSwitchToast = useCallback(() => {
    if (switchToastRef.current) toast.dismiss(switchToastRef.current);
    switchToastRef.current = null;
  }, []);

  const applyToSession = useCallback(
    (sessionId: string, from: PermissionState, target: PermissionTarget) => {
      const token = ++requestSeqRef.current;
      const latest = latestRequestRef.current;
      const changesMode = target.mode !== undefined;
      latest.set(`plan:${sessionId}`, { token, settled: false });
      setPlanOverride({ sessionId, on: target.plan, token });
      if (target.mode !== undefined) {
        latest.set(`mode:${sessionId}`, { token, settled: false });
        setMode(target.mode);
        setSource("session");
      }
      void switchSessionPermission(
        (name, payload) => getCoreClient().dispatch({ name, payload }),
        sessionId,
        from,
        target,
      ).then(({ state, error }) => {
        setPlanOverride((cur) => (cur?.token === token ? null : cur));
        for (const kind of ["plan", "mode"]) {
          if (latest.get(`${kind}:${sessionId}`)?.token === token) {
            latest.set(`${kind}:${sessionId}`, { token, settled: true });
          }
        }
        const superseded =
          latest.get(`${changesMode ? "mode" : "plan"}:${sessionId}`)?.token !== token;
        const onScreen = currentRealSessionId() === sessionId;
        if (changesMode && onScreen && !superseded) {
          setMode(state.mode);
          setSource(state.source);
        }
        // A newer choice in the same session reports its own outcome.
        if (error === undefined || superseded) return;
        if (onScreen) dismissSwitchToast();
        toast.error(formatUserError(error, t), { title: t("permissions.switchFailed") });
      });
    },
    [dismissSwitchToast, t],
  );
  applyToSessionRef.current = applyToSession;

  // The Undo of a session (or draft) that is no longer shown would act out of sight.
  const realSessionId = isRealSessionId(activeSessionId) ? activeSessionId : null;
  const toastScopeRef = useRef(realSessionId);
  useEffect(() => {
    if (toastScopeRef.current === realSessionId) return;
    toastScopeRef.current = realSessionId;
    dismissSwitchToast();
  }, [dismissSwitchToast, realSessionId]);

  /** Switches at once, then offers Undo; a failure puts everything back and says so. */
  const change = useCallback(
    (target: PermissionTarget) => {
      setOpen(false);
      requestComposerFocus();
      const from: PermissionState = { plan: isPlanActive, mode, source };
      const changesMode = target.mode !== undefined;
      let undo: () => void;

      if (realSessionId && connectionState === "connected" && !isFixtureMode()) {
        pendingModeRef.current = null;
        pendingPlanRef.current = false;
        setDraftPlanOn(false);
        setPendingPermissionMode(null);
        applyToSession(realSessionId, from, target);
        undo = () =>
          applyToSession(
            realSessionId,
            {
              plan: target.plan,
              mode: target.mode ?? from.mode,
              source: changesMode ? "session" : from.source,
            },
            { plan: from.plan, ...(changesMode ? { mode: from.mode } : {}) },
          );
      } else {
        // No session to tell yet: hold the choice until there is one.
        const hold = (next: PermissionState, pending: PermissionMode | null) => {
          setDraftPlanOn(next.plan);
          if (changesMode) {
            setMode(next.mode);
            setSource(next.source);
          }
          if (isFixtureMode()) return;
          pendingPlanRef.current = next.plan;
          if (changesMode) {
            pendingModeRef.current = pending;
            setPendingPermissionMode(pending);
          }
        };
        const prevPending = pendingModeRef.current;
        hold(
          { plan: target.plan, mode: target.mode ?? from.mode, source: "session" },
          target.mode ?? null,
        );
        undo = () => hold(from, prevPending);
      }

      if (target.plan === from.plan && (target.mode ?? from.mode) === from.mode) return;
      const label = target.plan
        ? t("permissions.modes.plan.label")
        : t(`permissions.modes.${target.mode ?? from.mode}.label`);
      dismissSwitchToast();
      switchToastRef.current = toast.message(t("permissions.switched", { mode: label }), {
        durationMs: SWITCH_TOAST_MS,
        action: {
          label: t("common.undo"),
          onClick: () => {
            if (currentRealSessionId() === realSessionId) undo();
          },
        },
      });
    },
    [
      applyToSession,
      dismissSwitchToast,
      connectionState,
      isPlanActive,
      mode,
      realSessionId,
      setPendingPermissionMode,
      source,
      t,
    ],
  );

  const handleSelectPlan = useCallback(() => {
    if (!isControlled) change({ plan: true });
  }, [change, isControlled]);

  const handleSelect = useCallback(
    (nextMode: PermissionMode) => {
      if (isControlled) {
        onChange?.(nextMode);
        setOpen(false);
        return;
      }
      change({ plan: false, mode: nextMode });
    },
    [change, isControlled, onChange],
  );

  // A child session has no plan of its own, and a running plan cannot go back to planning.
  const planAvailable = !activeSession?.parentSessionId && sessionPlanState !== "executing";

  // Cycles Plan -> Review -> Default -> Auto (desktop/hardware keyboard).
  useEffect(() => {
    if (isControlled || disabled) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (!matchesKeybindingEvent(e, cycleBinding)) return;
      const isChord = e.metaKey || e.ctrlKey || e.altKey;
      if (!open && document.querySelector(MODAL_SELECTOR) !== null) {
        if (isChord) e.preventDefault();
        return;
      }
      // A binding without a modifier (Shift+Tab) still has to move focus elsewhere in the app.
      const target = e.target as HTMLElement | null;
      const inComposerOrBody =
        !target || target === document.body || Boolean(target.closest("[data-composer-dropzone]"));
      if (!isChord && !inComposerOrBody) return;
      e.preventDefault();
      if (e.repeat || (realSessionId && connectionState !== "connected")) return;

      const next = nextPermissionCycleKey(isPlanActive ? "plan" : effectiveMode, {
        supportedModes: supportedPermissionModes,
        planAvailable,
      });
      if (next === "plan") handleSelectPlan();
      else if (next) handleSelect(next);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    connectionState,
    cycleBinding,
    disabled,
    effectiveMode,
    handleSelect,
    handleSelectPlan,
    isControlled,
    isPlanActive,
    open,
    planAvailable,
    realSessionId,
    supportedPermissionModes,
  ]);

  const handleOpenSettings = () => {
    suppressComposerFocusRef.current = true;
    setOpen(false);
    openSettings("general");
  };

  const currentMeta = PERMISSION_MODES.find((m) => m.id === effectiveMode) ?? PERMISSION_MODES[1]!;
  const CurrentIcon = isPlanActive ? ClipboardList : currentMeta.icon;
  const isTurbo = !isPlanActive && effectiveMode === "turbo";
  const triggerLabel = isPlanActive
    ? t("permissions.modes.plan.label")
    : t(currentMeta.labelKey);
  const triggerColorVar = isPlanActive ? "var(--tone-read)" : currentMeta.colorVar;

  const triggerSummary = `${t("permissions.title")}: ${triggerLabel}`;

  const triggerNode = (
    <PopoverTrigger
      type="button"
      disabled={disabled}
      aria-label={triggerSummary}
      className={cn(
        "group inline-flex shrink-0 items-center gap-1.5 transition-colors duration-[120ms] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
        triggerVariant === "select"
          ? cn(
              "h-[30px] rounded-[7.5px] border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 text-[12.5px] font-medium text-[var(--fg)] shadow-[var(--shadow-control)] hover:border-[var(--border-strong)] hover:bg-[var(--hover)] data-[state=open]:border-[var(--border-strong)]",
              fullWidth ? "w-full min-w-0" : "min-w-[148px]",
            )
          : cn(
              "h-7 rounded-full px-2 text-[12px] font-medium text-[var(--fg-muted)] hover:bg-[var(--hover)] hover:text-[var(--fg)] data-[state=open]:bg-[var(--hover)] data-[state=open]:text-[var(--fg)]",
              isTurbo &&
                "bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] text-[var(--warning)] hover:bg-[color-mix(in_srgb,var(--warning)_15%,transparent)] hover:text-[var(--warning)] data-[state=open]:bg-[color-mix(in_srgb,var(--warning)_15%,transparent)]",
              isPlanActive &&
                "bg-[color-mix(in_srgb,var(--tone-read)_12%,transparent)] text-[var(--tone-read)] hover:bg-[color-mix(in_srgb,var(--tone-read)_18%,transparent)] hover:text-[var(--tone-read)] data-[state=open]:bg-[color-mix(in_srgb,var(--tone-read)_18%,transparent)]",
            ),
      )}
    >
      <CurrentIcon
        style={triggerVariant === "select" || isTurbo || isPlanActive ? { color: triggerColorVar } : undefined}
        className={cn(
          "size-3.5 shrink-0",
          triggerVariant === "ghost" &&
            !isTurbo &&
            !isPlanActive &&
            "text-[var(--fg-subtle)] group-hover:text-[var(--fg)]",
        )}
        strokeWidth={1.5}
      />
      <span
        className={cn(
          "min-w-0 truncate text-left",
          triggerVariant === "select" ? "flex-1" : "mira-compact-hide-label",
        )}
      >
        {triggerLabel}
      </span>
      <ChevronDown
        className={cn(
          "size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] group-data-[state=open]:rotate-180",
          triggerVariant === "ghost" && "mira-compact-hide-label",
        )}
        strokeWidth={1.5}
      />
    </PopoverTrigger>
  );

  return (
    <Popover open={open && !disabled} onOpenChange={(next) => { if (!disabled) setOpen(next); }}>
      {triggerVariant === "ghost" && !open ? (
        <Tooltip content={triggerSummary} side="top">
          {triggerNode}
        </Tooltip>
      ) : (
        triggerNode
      )}

      <PopoverContent
        side={side}
        align={align}
        className="w-[300px] p-1"
        onOpenAutoFocus={(e) => {
          const selectedOption = (
            e.currentTarget as HTMLElement | null
          )?.querySelector<HTMLButtonElement>(
            'button[role="option"][aria-selected="true"]:not(:disabled)',
          );
          if (selectedOption) {
            e.preventDefault();
            selectedOption.focus();
          }
        }}
        onKeyDown={(e) => {
          if (
            e.key !== "ArrowDown" &&
            e.key !== "ArrowUp" &&
            e.key !== "Home" &&
            e.key !== "End"
          ) {
            return;
          }
          e.preventDefault();
          const buttons = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>(
              'button[role="option"]:not(:disabled)',
            ),
          );
          if (buttons.length === 0) return;
          const currentIdx = buttons.indexOf(
            document.activeElement as HTMLButtonElement,
          );
          let nextIdx = 0;
          if (e.key === "Home") {
            nextIdx = 0;
          } else if (e.key === "End") {
            nextIdx = buttons.length - 1;
          } else {
            const delta = e.key === "ArrowDown" ? 1 : -1;
            nextIdx =
              currentIdx === -1
                ? delta > 0
                  ? 0
                  : buttons.length - 1
                : (currentIdx + delta + buttons.length) % buttons.length;
          }
          buttons[nextIdx]?.focus();
        }}
        onCloseAutoFocus={(e) => {
          if (suppressComposerFocusRef.current) {
            suppressComposerFocusRef.current = false;
            return;
          }
          if (!isControlled) {
            e.preventDefault();
            requestComposerFocus();
          }
        }}
      >
        <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[12px] font-medium text-[var(--fg-subtle)]">
          <span>{t("permissions.title")}</span>
          {!isControlled && !isCoarsePointer && (
            <span className="font-mono text-[10.5px] font-normal text-[var(--fg-subtle)]">
              {formatKeybindingDisplay(cycleBinding)}
            </span>
          )}
        </div>

        <div
          role="listbox"
          aria-label={t("permissions.title")}
          className="space-y-0.5"
        >
          {!isControlled && (
            <div>
              <button
                type="button"
                role="option"
                aria-selected={isPlanActive}
                onClick={handleSelectPlan}
                className={cn(
                  "ui-row flex w-full cursor-pointer items-start gap-2.5 rounded-[8px] px-2.5 py-2 text-left",
                  isPlanActive && "bg-[var(--selected)]",
                )}
              >
                <ClipboardList
                  style={{ color: "var(--tone-read)" }}
                  className="mt-0.5 size-4 shrink-0"
                  strokeWidth={1.5}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium leading-4 text-[var(--fg)]">
                      {t("permissions.modes.plan.label")}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
                    {t("permissions.modes.plan.description")}
                  </div>
                </div>
                {isPlanActive && (
                  <Check
                    className="mt-0.5 size-3.5 shrink-0 text-[var(--brand)]"
                    strokeWidth={1.85}
                  />
                )}
              </button>
            </div>
          )}
          {PERMISSION_MODES.map((opt) => {
            const Icon = opt.icon;
            const selected = !isPlanActive && opt.id === effectiveMode;
            const unsupported =
              Boolean(supportedPermissionModes) && !supportedPermissionModes!.includes(opt.id);
            const fromSettings =
              opt.id === settingsMode &&
              (!isControlled && source === "settings" ? true : !selected);

            const optionBtn = (
              <button
                type="button"
                role="option"
                aria-selected={selected}
                disabled={unsupported}
                onClick={() => {
                  if (!unsupported) handleSelect(opt.id);
                }}
                className={cn(
                  "ui-row flex w-full items-start gap-2.5 rounded-[8px] px-2.5 py-2 text-left",
                  unsupported ? "cursor-not-allowed opacity-45" : "cursor-pointer",
                  selected && "bg-[var(--selected)]",
                )}
              >
                <Icon
                  style={{ color: opt.colorVar }}
                  className="mt-0.5 size-4 shrink-0"
                  strokeWidth={1.5}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium leading-4 text-[var(--fg)]">
                      {t(opt.labelKey)}
                    </span>
                    {fromSettings && (
                      <Tooltip content={t("permissions.fromSettingsTooltip")} side="top">
                        <span className="inline-flex h-[17px] items-center rounded-[4px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
                          {t("permissions.fromSettings")}
                        </span>
                      </Tooltip>
                    )}
                  </div>
                  <div className="mt-0.5 text-[12px] leading-4 text-[var(--fg-muted)]">
                    {t(opt.descKey)}
                  </div>
                </div>
                {selected && (
                  <Check
                    className="mt-0.5 size-3.5 shrink-0 text-[var(--brand)]"
                    strokeWidth={1.85}
                  />
                )}
              </button>
            );

            if (unsupported) {
              return (
                <Tooltip key={opt.id} content={t("permissions.unsupportedByRuntime")} side="left">
                  <div className="w-full">{optionBtn}</div>
                </Tooltip>
              );
            }

            return <div key={opt.id}>{optionBtn}</div>;
          })}
        </div>

        {!isControlled && (
          <div className="mt-1 border-t border-[var(--border)] pt-1">
            <button
              type="button"
              onClick={handleOpenSettings}
              className="ui-row flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
            >
              <span className="flex min-w-0 items-center gap-2">
                <Settings className="size-3.5 shrink-0 text-[var(--fg-subtle)]" strokeWidth={1.5} />
                <span className="truncate">{t("permissions.openSettings")}</span>
              </span>
              <ChevronRight
                className="size-3.5 shrink-0 text-[var(--fg-subtle)]"
                strokeWidth={1.5}
              />
            </button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
});
